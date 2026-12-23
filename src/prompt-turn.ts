/**
 * Working out what the user typed.
 *
 * What Autopilot captures from a prompt is marked user-verified, and a typed
 * rule can make Guard deny an action, so it has to come from the user. The
 * prompt hook alone does not show that. Both hosts also run it on turns nobody
 * typed: a background task or another session reporting back, a scheduled
 * prompt firing, a continuation after compaction, a parent agent briefing a
 * subagent. The payload has the same fields each time, so this reads the few
 * that do tell and then the text. A turn it cannot place counts as automatic.
 * That costs one turn's memory work; the other mistake would let a log line
 * speak for the user.
 */

import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';

export interface PromptTurn {
  /** The host or another agent started this turn, not the user or a caller. */
  automatic: boolean;
  /**
   * Whether a person can have typed it. False for an automatic turn and for a
   * headless run, whose prompt comes from a program.
   */
  typed: boolean;
  /** The prompt without pasted text and without what an editor attached. */
  text: string;
}

// Claude Code sets this for every process it starts. The desktop app and the
// editor extensions have names of their own; these are the programmatic ones.
const HEADLESS_ENTRYPOINT = /^(?:sdk-|claude-code-github-action$)/;

// The id is random, so text inside a paste cannot close its own block.
const PASTED_TEXT = /<pasted_content id="([^"]*)">[\s\S]*?(?:<\/pasted_content id="\1">|$)/g;
const EDITOR_ATTACHMENT = /<(ide_opened_file|ide_selection)>[\s\S]*?<\/\1>/g;

// The envelopes hosts deliver their own messages in. One of them anywhere means
// the turn is at least partly the host's.
const HOST_ENVELOPE =
  /<(?:task-notification|system-reminder|teammate-message|agent-message|cross-session-message|heartbeat)\b/i;
// Channels name their own tags, so any markup in first place is suspect.
const LEADING_MARKUP = /^<\/?[a-z][\w-]*(?=[\s/>])/i;
const HOST_OPENING =
  /^(?:another claude session sent|a peer session sent|activity was observed in the bound conversation|this session is being continued from a previous conversation|below is a conversation log|stop hook feedback:|\[(?:system notification|scheduled task|workflow harness)\b)/i;

const SCHEDULING_TOOLS = ['CronCreate', 'ScheduleWakeup'];
const TRANSCRIPT_CHUNK_BYTES = 16 * 1024 * 1024;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function readPromptTurn(
  payload: Record<string, unknown>,
  host: 'claude-code' | 'codex',
  env: NodeJS.ProcessEnv = process.env,
): PromptTurn {
  const own = text(payload.prompt)
    .replace(PASTED_TEXT, '\n')
    .replace(EDITOR_ATTACHMENT, '\n')
    .trim();
  const automatic =
    // Both hosts set agent_id only inside a subagent, whose prompts its parent wrote.
    Boolean(text(payload.agent_id)) ||
    // Some Claude Code versions name the scheduler that started the turn here.
    Boolean(text(payload.source)) ||
    HOST_ENVELOPE.test(own) ||
    LEADING_MARKUP.test(own) ||
    HOST_OPENING.test(own);
  const headless =
    host === 'claude-code' && HEADLESS_ENTRYPOINT.test(env['CLAUDE_CODE_ENTRYPOINT'] ?? '');
  return { automatic, typed: !automatic && !headless, text: own };
}

function schedulesPrompt(line: string, tool: string, prompt: string): boolean {
  // Most lines that name the tool only list it as available.
  if (!line.includes(JSON.stringify(prompt).slice(1, -1))) return false;
  const row = JSON.parse(line) as { message?: { content?: unknown } };
  const content = row.message?.content;
  return (
    Array.isArray(content) &&
    content.some(
      (block: { name?: unknown; input?: { prompt?: unknown } } | null) =>
        block?.name === tool && text(block.input?.prompt) === prompt,
    )
  );
}

function linesSchedulePrompt(lines: Buffer, prompt: string): boolean {
  for (const tool of SCHEDULING_TOOLS) {
    let at = lines.indexOf(`"${tool}"`);
    while (at !== -1) {
      const newline = lines.indexOf('\n', at);
      const end = newline === -1 ? lines.length : newline;
      const line = lines.toString('utf8', lines.lastIndexOf('\n', at) + 1, end);
      if (schedulesPrompt(line, tool, prompt)) return true;
      at = lines.indexOf(`"${tool}"`, end);
    }
  }
  return false;
}

/**
 * Whether the agent scheduled this very prompt earlier in the session. Claude
 * Code submits a scheduled prompt as bare text, exactly like a typed one, but
 * the call that scheduled it is in the transcript by then. A transcript that is
 * there and cannot be read counts as a yes; one that is not there yet belongs
 * to a session that has scheduled nothing.
 *
 * Transcripts can pass a gigabyte, so this reads in chunks and decodes only
 * lines that name a scheduling tool. `lastBytes` limits it to the end of the
 * file, for a caller that can live with missing an old schedule.
 */
export function promptWasScheduled(
  payload: Record<string, unknown>,
  lastBytes = Infinity,
): boolean {
  const prompt = text(payload.prompt);
  const transcript = text(payload.transcript_path);
  if (!prompt || !transcript || !existsSync(transcript)) return false;
  let file: number | undefined;
  try {
    file = openSync(transcript, 'r');
    let position = Math.max(0, fstatSync(file).size - lastBytes);
    let partialFirstLine = position > 0;
    let rest = Buffer.alloc(0);
    const chunk = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
    for (;;) {
      const read = readSync(file, chunk, 0, chunk.length, position);
      if (read === 0) return !partialFirstLine && linesSchedulePrompt(rest, prompt);
      position += read;
      const data = Buffer.concat([rest, chunk.subarray(0, read)]);
      const start = partialFirstLine ? data.indexOf('\n') + 1 : 0;
      const end = data.lastIndexOf('\n') + 1;
      partialFirstLine &&= end === 0;
      if (linesSchedulePrompt(data.subarray(start, end), prompt)) return true;
      rest = data.subarray(end);
    }
  } catch {
    return true;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}
