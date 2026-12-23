// What README.md tells a user Guard will and will not stop, checked through the
// PreToolUse hook that an installed host runs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';
import { TRUST_CONTEXT_KEY, USER_VERIFIED_TRUST } from '../dist/src/trust.js';

const TEST_DIR = './test-guard-claims-data';
const PROJECT = resolve(TEST_DIR, 'project');
const DEPLOY = 'npm run deploy';
const DAY_MS = 24 * 60 * 60 * 1000;

function openStore(agent = 'claude-code') {
  return new Audrey({
    dataDir: TEST_DIR,
    agent,
    embedding: { provider: 'mock', dimensions: 8 },
  });
}

describe('what the README says Guard blocks', () => {
  let audrey;
  let calls;

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
    mkdirSync(join(PROJECT, '.git'), { recursive: true });
    calls = 0;
    audrey = openStore();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await audrey.closeAsync();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
  });

  function hook(event, command, extra = {}, store = audrey) {
    return runAutopilotHook(
      store,
      {
        hook_event_name: event,
        session_id: 'session-1',
        cwd: PROJECT,
        tool_name: 'Bash',
        tool_input: { command },
        ...extra,
      },
      { host: 'claude-code' },
    );
  }

  async function propose(command, extra = {}, store = audrey) {
    const result = await hook(
      'PreToolUse',
      command,
      { tool_use_id: `c${++calls}`, ...extra },
      store,
    );
    const output = result.output.hookSpecificOutput ?? {};
    return {
      silent: Object.keys(result.output).length === 0,
      denied: output.permissionDecision === 'deny',
      text: output.permissionDecisionReason ?? output.additionalContext ?? '',
    };
  }

  async function fail(command, error) {
    await propose(command);
    await hook('PostToolUseFailure', command, { tool_use_id: `c${calls}`, error });
    return audrey.db
      .prepare("SELECT id FROM memory_events WHERE outcome = 'failed' ORDER BY id DESC LIMIT 1")
      .get().id;
  }

  it('denies the retry in another session of the same agent, with evidence', async () => {
    const failureId = await fail(DEPLOY, 'deployment target is missing');
    const retry = await propose(DEPLOY, { session_id: 'session-2' });
    expect(retry.denied).toBe(true);
    expect(retry.text).toContain('deployment target is missing');
    expect(retry.text).toContain(failureId);

    const other = openStore('another-agent');
    try {
      expect((await propose(DEPLOY, {}, other)).denied).toBe(false);
    } finally {
      await other.closeAsync();
    }
  });

  it('clears the block after a later recorded success of the same action', async () => {
    await fail(DEPLOY, 'deployment target is missing');
    expect((await propose(DEPLOY)).denied).toBe(true);

    await hook('PostToolUse', DEPLOY, {
      tool_use_id: 'ran-outside-guard',
      tool_response: { exit_code: 0, stdout: 'deployed' },
    });
    expect((await propose(DEPLOY)).denied).toBe(false);
  });

  it('holds the exact-failure block for seven days', async () => {
    const failureId = await fail(DEPLOY, 'deployment target is missing');
    const age = days =>
      audrey.db
        .prepare('UPDATE memory_events SET created_at = ? WHERE id = ? OR tool_name = ?')
        .run(new Date(Date.now() - days * DAY_MS).toISOString(), failureId, 'Bash');
    age(6);
    expect((await propose(DEPLOY)).denied).toBe(true);
    age(8);
    expect((await propose(DEPLOY)).denied).toBe(false);
  });

  it('does not treat every shell command as suspect because one failed', async () => {
    await fail(DEPLOY, 'deployment target is missing');
    for (const command of ['npm run build', 'npm run deploy:staging', 'mkdir out']) {
      expect([command, (await propose(command)).denied]).toEqual([command, false]);
    }
  });

  it('matches a remembered failure by what the command runs', async () => {
    vi.stubEnv('AUDREY_GUARD_CAUTIONS', 'on');
    await fail(DEPLOY, 'deployment target is missing');
    const cites = async command => (await propose(command)).text.includes('command=npm run deploy');
    expect(await cites('cd packages/app && npm run deploy -- --verbose')).toBe(true);
    expect(await cites('npm run lint')).toBe(false);
  });

  it('prints the excerpt under "Looking is not doing"', async () => {
    const lesson =
      'Before running npm run deploy, run npm run db:generate because Prisma client must be generated first.';
    await fail(DEPLOY, 'Prisma client was not generated. Run npm run db:generate before deploy.');
    await audrey.encode({
      content: lesson,
      source: 'told-by-user',
      tags: ['must-follow', 'deploy', 'prisma', 'failure-prevention'],
      context: { cwd: PROJECT, [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST },
    });

    for (const look of [
      'grep -rn "prisma" src/',
      'git status --short',
      'cat prisma/schema.prisma',
    ]) {
      expect([look, (await propose(look)).silent]).toEqual([look, true]);
    }
    const deploy = await propose(DEPLOY);
    expect(deploy.denied).toBe(true);
    expect(deploy.text).toContain(
      'recent_failure (high): "This exact Bash action failed before: Prisma client was not generated.',
    );
    expect(deploy.text).toContain(`must_follow (high): ${JSON.stringify(lesson)}`);

    // The way out that the rule describes also ends the repeat.
    await propose('npm run db:generate');
    await hook('PostToolUse', 'npm run db:generate', {
      tool_use_id: `c${calls}`,
      tool_response: { exit_code: 0, stdout: 'generated' },
    });
    expect((await propose(DEPLOY)).denied).toBe(false);
  });
});
