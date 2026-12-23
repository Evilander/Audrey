import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Audrey, inferAutopilotOutcome, runAutopilotHook } from '../dist/src/index.js';

const outcome = (host, tool_name, tool_response, extra = {}) =>
  inferAutopilotOutcome(
    { hook_event_name: 'PostToolUse', tool_name, tool_response, ...extra },
    'PostToolUse',
    host,
  );

describe('outcomes Codex reports', () => {
  it('does not read a status into what a shell command printed', () => {
    for (const output of [
      '',
      'all good',
      'Exit code: 1',
      'Exit code 1\nfrom a log file',
      'job 17: process exited with code 2',
      'command exited with status 0',
      'Exit code: 0\nWall time: 0 seconds',
    ]) {
      expect(outcome('codex', 'Bash', output)).toBe('unknown');
    }
  });

  it('uses an exit status when the payload has one', () => {
    expect(outcome('codex', 'Bash', { exit_code: 0 })).toBe('succeeded');
    expect(outcome('codex', 'Bash', { exit_code: 3 })).toBe('failed');
  });

  it('reads the header Codex puts on a patch result', () => {
    const result = (code, text) => `Exit code: ${code}\nWall time: 0 seconds\nOutput:\n${text}`;
    expect(outcome('codex', 'apply_patch', result(0, 'Success. Updated files.'))).toBe('succeeded');
    expect(outcome('codex', 'apply_patch', result(1, 'patch does not apply'))).toBe('failed');
    expect(outcome('codex', 'apply_patch', 'patch rejected by user')).toBe('unknown');
  });

  it('judges an MCP call by the flag of its result, not by the data in it', () => {
    const block = text => ({ content: [{ type: 'text', text }] });
    expect(outcome('codex', 'mcp__ci__get_run', block('run 12 exited with code 1'))).toBe(
      'succeeded',
    );
    expect(
      outcome('codex', 'mcp__ci__get_run', {
        ...block('{"status":"failed"}'),
        structuredContent: { status: 'failed', error: 'tests' },
      }),
    ).toBe('succeeded');
    expect(outcome('codex', 'mcp__ci__get_run', { ...block('no such run'), isError: true })).toBe(
      'failed',
    );
    expect(outcome('codex', 'mcp__ci__get_run', 'something else')).toBe('unknown');
  });
});

describe('outcomes Claude Code reports', () => {
  it('takes PostToolUse as the success it is, whatever the output says', () => {
    expect(outcome('claude-code', 'Bash', { stdout: 'process exited with code 1' })).toBe(
      'succeeded',
    );
    expect(outcome('claude-code', 'mcp__ci__get_run', { status: 'failed', error: 'tests' })).toBe(
      'succeeded',
    );
    expect(outcome('claude-code', 'mcp__web__fetch', { code: 200, body: 'ok' })).toBe('succeeded');
    expect(outcome('claude-code', 'mcp__web__fetch', 'the job exited with code 1')).toBe(
      'succeeded',
    );
  });

  it('recognises the error text it passes for a failed command', () => {
    expect(outcome('claude-code', 'Bash', 'Exit code 1\nError: no such module')).toBe('failed');
  });

  it('leaves a command open while it runs in the background', () => {
    expect(outcome('claude-code', 'Bash', { stdout: '', backgroundTaskId: 'b1' })).toBe('unknown');
  });

  it('does not count a command stopped halfway as a success or a failure', () => {
    const stopped = { stdout: 'step 1 of 3', stderr: '', interrupted: true };
    expect(outcome('claude-code', 'Bash', stopped)).toBe('unknown');
    expect(outcome('claude-code', 'Bash', { ...stopped, exitCode: 137 })).toBe('unknown');
    expect(outcome('claude-code', 'Bash', { ...stopped, interrupted: false })).toBe('succeeded');
  });

  it('does not blame an action that was interrupted', () => {
    const failure = is_interrupt =>
      inferAutopilotOutcome(
        {
          hook_event_name: 'PostToolUseFailure',
          tool_name: 'Bash',
          error: 'aborted',
          is_interrupt,
        },
        'PostToolUseFailure',
        'claude-code',
      );
    expect(failure(true)).toBe('unknown');
    expect(failure(false)).toBe('failed');
    expect(failure(undefined)).toBe('failed');
  });
});

describe('what an outcome leads to', () => {
  let audrey;
  let directory;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'audrey-hook-outcomes-'));
    mkdirSync(join(directory, 'project', '.git'), { recursive: true });
    audrey = new Audrey({
      dataDir: join(directory, 'data'),
      agent: 'codex',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(async () => {
    await audrey.closeAsync();
    rmSync(directory, { recursive: true, force: true });
  });

  async function call(id, tool_name, tool_input, tool_response, host = 'codex') {
    const base = {
      session_id: 'session-1',
      cwd: join(directory, 'project'),
      tool_use_id: id,
      tool_name,
      tool_input,
    };
    const before = await runAutopilotHook(
      audrey,
      { hook_event_name: 'PreToolUse', ...base },
      { host },
    );
    const after = await runAutopilotHook(
      audrey,
      { hook_event_name: 'PostToolUse', ...base, tool_response },
      { host },
    );
    return { before, after };
  }

  it('neither learns from nor blocks on a Codex command that only printed a failure', async () => {
    const command = { command: 'node scripts/report.mjs --last' };
    const output = 'last run: process exited with code 1';
    const { after } = await call('c1', 'Bash', command, output);
    expect(after.learnedFailureId).toBeUndefined();
    const recorded = audrey.db
      .prepare('SELECT event_type, outcome FROM memory_events WHERE receipt_id = ?')
      .get(after.receiptId);
    expect({ ...recorded }).toEqual({ event_type: 'PostToolUse', outcome: 'unknown' });
    const { before } = await call('c2', 'Bash', command, output);
    expect(before.output).toEqual({});
  });

  it('keeps blocking a failed command after a retry the user stopped', async () => {
    const deploy = { command: 'npm run deploy' };
    const hook = input =>
      runAutopilotHook(
        audrey,
        { session_id: 'session-1', cwd: join(directory, 'project'), ...input },
        { host: 'claude-code' },
      );
    await call('c1', 'Bash', deploy, 'Exit code 1\nSTRIPE_KEY unset', 'claude-code');
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'retry the deploy' });
    const stopped = { stdout: 'step 1 of 3', interrupted: true };
    const { before } = await call('c2', 'Bash', deploy, stopped, 'claude-code');
    expect(before.output).toEqual({});

    const again = await hook({
      hook_event_name: 'PreToolUse',
      tool_use_id: 'c3',
      tool_name: 'Bash',
      tool_input: deploy,
    });
    expect(again.output.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('remembers what a failed MCP call said', async () => {
    const { after } = await call(
      'c1',
      'mcp__github__create_issue',
      { title: 'x' },
      { content: [{ type: 'text', text: 'Validation failed: labels must exist' }], isError: true },
    );
    const learned = audrey.db
      .prepare('SELECT content FROM episodes WHERE id = ?')
      .get(after.learnedFailureId);
    expect(learned.content).toContain('labels must exist');
  });
});
