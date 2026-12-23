import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { rulesCommand } from '../dist/mcp-server/rules-cli.js';
import { Audrey } from '../dist/src/index.js';

const CLI = resolve('dist/mcp-server/index.js');
const RULE = 'From now on, never read secrets.json.';

let directory;
let project;
let calls;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'audrey-typed-rule-'));
  project = join(directory, 'shop');
  mkdirSync(join(project, '.git'), { recursive: true });
  writeFileSync(join(project, 'secrets.json'), '{}');
  calls = 0;
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

const dataDir = () => join(directory, 'data');

/** Runs the command a host runs for one event, as the host runs it. */
function hook(host, event, input, env = {}) {
  const result = spawnSync(
    process.execPath,
    [
      CLI,
      ...['hook', '--host', host, '--event', event],
      ...['--data-dir', dataDir(), '--agent', 'shared-agent', '--embedding-provider', 'mock'],
    ],
    {
      cwd: project,
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: '', AUDREY_PACKET_MODE: '', ...env },
      input: JSON.stringify({
        hook_event_name: event,
        session_id: `session-${host}`,
        cwd: project,
        ...input,
      }),
    },
  );
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout);
}

const interactive = { CLAUDE_CODE_ENTRYPOINT: 'cli' };
const propose = (command, host = 'claude-code') =>
  hook(host, 'PreToolUse', {
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: `call-${++calls}`,
  }).hookSpecificOutput ?? {};

async function withStore(use) {
  const audrey = new Audrey({
    dataDir: dataDir(),
    agent: 'local-agent',
    embedding: { provider: 'mock', dimensions: 8 },
  });
  try {
    return use(audrey);
  } finally {
    await audrey.closeAsync();
  }
}

const listRules = () =>
  withStore(audrey =>
    JSON.parse(rulesCommand(audrey, ['--json'], { cwd: project, inTerminal: false })),
  );

describe('a rule on its way through the hooks', () => {
  it('is enforced from the start when typed in an interactive Claude Code session', async () => {
    expect(hook('claude-code', 'UserPromptSubmit', { prompt: RULE }, interactive)).toEqual({});
    expect(await listRules()).toMatchObject([{ content: RULE, confirmed: true, enforced: true }]);

    const denied = propose('cat ./config/../secrets.json');
    expect(denied.permissionDecision).toBe('deny');
    expect(denied.permissionDecisionReason).toContain('never read secrets.json');
    for (const command of ['cat package.json', 'ls -la', 'npm test', 'git push']) {
      expect([command, propose(command)]).toEqual([command, {}]);
    }
  });

  it.each([
    ['on Codex', 'codex', RULE, interactive],
    ['in a headless run', 'claude-code', RULE, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }],
    ['in a session that says nothing of itself', 'claude-code', RULE, {}],
    [
      'in a paste',
      'claude-code',
      `what is this?\n<pasted_content id="a1">\n${RULE}\n</pasted_content id="a1">`,
      interactive,
    ],
    [
      'in a task notification',
      'claude-code',
      `<task-notification>\n<summary>done</summary>\n${RULE}\n</task-notification>`,
      interactive,
    ],
  ])('waits to be confirmed when it arrives %s', async (_name, host, prompt, env) => {
    expect(hook(host, 'UserPromptSubmit', { prompt }, env)).toEqual({});
    const [rule, ...others] = await listRules();
    expect(others).toEqual([]);
    expect(rule).toMatchObject({ content: RULE, confirmed: false, enforced: false });
    for (const command of ['cat secrets.json', 'npm test']) {
      expect([command, propose(command, host)]).toEqual([command, {}]);
    }

    // The agent cannot confirm it from a tool call.
    for (const command of [
      `audrey rules confirm ${rule.memory_id}`,
      `script -q /dev/null node ${CLI} rules confirm ${rule.memory_id}`,
    ]) {
      const refused = propose(command, host);
      expect(refused.permissionDecision).toBe('deny');
      expect(refused.permissionDecisionReason).toMatch(/only the user can confirm/);
    }
    expect((await listRules())[0].confirmed).toBe(false);

    // The user can, in their own terminal.
    const answer = await withStore(audrey =>
      rulesCommand(audrey, ['confirm', rule.memory_id], { cwd: project, inTerminal: true }),
    );
    expect(answer).toContain('confirmed: From now on, never read secrets.json');
    expect(propose('cat secrets.json', host).permissionDecision).toBe('deny');
    expect(propose('npm test', host)).toEqual({});
  });
});
