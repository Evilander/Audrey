/**
 * Working out what the user typed.
 *
 * A rule captured from a prompt can make Guard deny an action, so it has to
 * come from the user. The prompt hook alone does not show that. Both hosts also
 * run it on turns nobody typed: a background task or another session reporting
 * back, a scheduled prompt firing, a continuation after compaction, a parent
 * agent briefing a subagent. The payload mostly has the same fields each time,
 * so this reads the few that do tell and then the text.
 *
 * Only a prompt with evidence that a person wrote it counts as typed. A rule
 * from any other waits until the user confirms it, which costs them one
 * command; the other mistake would let a log line speak for them.
 */

import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';

/**
 * Where a prompt came from:
 *
 * - `typed`: an interactive Claude Code session, and nothing says otherwise.
 * - `unproven`: most likely the user, but nothing shows it. Codex does not say
 *   whether a person or `codex exec` is behind a prompt.
 * - `headless`: a run whose prompt comes from a program.
 * - `automatic`: the host or another agent started the turn.
 */
export type PromptOrigin = 'typed' | 'unproven' | 'headless' | 'automatic';

export interface PromptTurn {
  origin: PromptOrigin;
  /** The host or another agent started this turn, not the user or a caller. */
  automatic: boolean;
  /** There is evidence that a person typed `text`. */
  typed: boolean;
  /** The prompt without what was pasted, piped in or attached by an editor. */
  text: string;
}

// Claude Code sets this for every process it starts. The desktop app and the
// editor extensions have names of their own; these are the programmatic ones.
// An app built on the Agent SDK is among them even when a person types into it,
// because nothing in the payload tells it from a script.
const HEADLESS_ENTRYPOINT = /^(?:sdk-|claude-code-github-action$)|_trigger$/;
// The ones a person sits in front of. A name that is new is not among them.
const INTERACTIVE_ENTRYPOINTS = new Set(['cli', 'claude-vscode', 'claude-desktop', 'remote']);

// The id is random, so text inside a paste cannot close its own block.
const PASTED_TEXT = /<pasted_content id="([^"]*)">[\s\S]*?(?:<\/pasted_content id="\1">|$)/g;
// Claude Code marks a paste of more than this, but not in every session. A
// text this long may be a paste that came without its mark.
const MAX_UNMARKED_CHARS = 800;
const MAX_UNMARKED_LINES = 3;
const EDITOR_TAG = /<\/?ide_(?:opened_file|selection)\b[^<>]*>/g;

// Codex ends whatever it puts in front of a request with this heading.
const CODEX_REQUEST_HEADING = '## My request for Codex:';
// `codex exec` appends piped input to the prompt in this block.
const CODEX_PIPED_INPUT = /^<stdin>$/m;

// The envelopes hosts deliver their own messages in. One of them anywhere means
// the turn is at least partly the host's.
const HOST_ENVELOPE =
  /<(?:task-notification|system-reminder|teammate-message|agent-message|cross-session-message|heartbeat)\b/i;
// Channels name their own tags, so any markup in first place is suspect.
const LEADING_MARKUP = /^<\/?[a-z][\w-]*(?=[\s/>])/i;
// A loop's prompt is a placeholder that Claude Code replaces when it fires, so
// the text is not the one in the call that scheduled it.
const HOST_OPENING =
  /^(?:another claude session sent|a peer session sent|activity was observed in the bound conversation|this session is being continued from a previous conversation|below is a conversation log|stop hook feedback:|\[(?:system notification|scheduled task|workflow harness)\b|# \/loop\b|# autonomous loop (?:tick|check)\b|<<[\w.-]+>>)/i;

const SCHEDULING_TOOLS = ['CronCreate', 'ScheduleWakeup'];
const TRANSCRIPT_CHUNK_BYTES = 16 * 1024 * 1024;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Drops everything between the first attachment's opening tag and the last
 * closing tag. These tags carry no id, so a selected file that holds one could
 * end its block early. When the last tag is an opening one, nothing says where
 * the attachment ends, and the rest goes too.
 */
function withoutAttachments(prompt: string): string {
  const tags = [...prompt.matchAll(EDITOR_TAG)];
  const isClosing = (tag: RegExpExecArray): boolean => tag[0].startsWith('</');
  const first = tags.find(tag => !isClosing(tag));
  if (!first) return prompt;
  const last = tags[tags.length - 1]!;
  const rest = isClosing(last) ? prompt.slice(last.index + last[0].length) : '';
  return `${prompt.slice(0, first.index)}\n${rest}`;
}

/**
 * The request in a Codex prompt: after the last heading, because a selection in
 * front of it can hold one, and before any piped input. A block that starts
 * ahead of the heading means one wrapper quotes the other. Which one is real
 * cannot be told, so then there is no request.
 */
function codexRequest(prompt: string): string {
  const heading = prompt.lastIndexOf(CODEX_REQUEST_HEADING);
  const start = heading === -1 ? 0 : heading + CODEX_REQUEST_HEADING.length;
  const piped = prompt.search(CODEX_PIPED_INPUT);
  return prompt.slice(start, piped === -1 ? undefined : Math.max(start, piped));
}

export function readPromptTurn(
  payload: Record<string, unknown>,
  host: 'claude-code' | 'codex',
  env: NodeJS.ProcessEnv = process.env,
): PromptTurn {
  const prompt = text(payload.prompt);
  const request = host === 'codex' ? codexRequest(prompt) : prompt;
  const own = withoutAttachments(request.replace(PASTED_TEXT, '\n')).trim();
  // Newer Claude Code versions say who wrote the prompt: "user" for one from the
  // composer, "sdk" for a headless run, and otherwise what started the turn.
  const source = text(payload.source);
  const automatic =
    // Both hosts set agent_id only inside a subagent, whose prompts its parent wrote.
    Boolean(text(payload.agent_id)) ||
    !['', 'user', 'sdk'].includes(source) ||
    HOST_ENVELOPE.test(own) ||
    LEADING_MARKUP.test(own) ||
    HOST_OPENING.test(own) ||
    // An envelope that quotes the heading has lost its opening tag by now.
    (host === 'codex' && LEADING_MARKUP.test(prompt));
  const origin = automatic ? 'automatic' : personOrigin(host, source, env, own);
  return { origin, automatic, typed: origin === 'typed', text: own };
}

/** Who is behind a turn that nothing marks as automatic. */
function personOrigin(
  host: 'claude-code' | 'codex',
  source: string,
  env: NodeJS.ProcessEnv,
  own: string,
): PromptOrigin {
  if (host !== 'claude-code') return 'unproven';
  const entrypoint = env['CLAUDE_CODE_ENTRYPOINT'] ?? '';
  const isHeadless = HEADLESS_ENTRYPOINT.test(entrypoint);
  if (source === 'sdk' || (source === '' && isHeadless)) return 'headless';
  // The payload says one thing and the environment another. A terminal opened
  // from inside a headless run looks like this, and so may something else.
  if (isHeadless) return 'unproven';
  const mayBePasted =
    own.length > MAX_UNMARKED_CHARS || own.split('\n').length > MAX_UNMARKED_LINES;
  const interactive = source === 'user' || INTERACTIVE_ENTRYPOINTS.has(entrypoint);
  return interactive && !mayBePasted ? 'typed' : 'unproven';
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
