// What a must-follow rule does when AUDREY_RULE_ENFORCEMENT is not set, which
// is how Audrey ships: it is reported and stops nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';
import { rulesCommand } from '../dist/mcp-server/rules-cli.js';
import { ruleEnforcementEnabled } from '../dist/src/preflight.js';
import { TRUST_CONTEXT_KEY, USER_VERIFIED_TRUST } from '../dist/src/trust.js';

const TEST_DIR = './test-rule-default-data';
const PROJECT = resolve(TEST_DIR, 'project');
const RULE = 'Never run npm publish from this repository.';

describe('must-follow rules without AUDREY_RULE_ENFORCEMENT', () => {
  let audrey;
  let calls;

  beforeEach(async () => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
    mkdirSync(join(PROJECT, '.git'), { recursive: true });
    calls = 0;
    audrey = new Audrey({
      dataDir: TEST_DIR,
      agent: 'claude-code',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await audrey.encode({
      content: RULE,
      source: 'told-by-user',
      tags: ['must-follow'],
      context: { cwd: PROJECT, [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST },
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await audrey.closeAsync();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
  });

  async function propose(command) {
    calls += 1;
    const { output } = await runAutopilotHook(
      audrey,
      {
        hook_event_name: 'PreToolUse',
        session_id: 'session-1',
        tool_use_id: `call-${calls}`,
        tool_name: 'Bash',
        tool_input: { command },
        cwd: PROJECT,
      },
      { host: 'claude-code' },
    );
    return output.hookSpecificOutput ?? {};
  }

  it('reads the setting as off unless it is on, 1, true or yes', () => {
    expect(ruleEnforcementEnabled({})).toBe(false);
    expect(ruleEnforcementEnabled({ AUDREY_RULE_ENFORCEMENT: 'off' })).toBe(false);
    expect(ruleEnforcementEnabled({ AUDREY_RULE_ENFORCEMENT: 'enforce' })).toBe(false);
    for (const value of ['on', '1', 'true', 'yes', ' ON ']) {
      expect(ruleEnforcementEnabled({ AUDREY_RULE_ENFORCEMENT: value })).toBe(true);
    }
  });

  it('lets through an action the rule forbids, and says nothing', async () => {
    vi.stubEnv('AUDREY_RULE_ENFORCEMENT', '');
    expect(await propose('npm publish')).toEqual({});
  });

  it('reports the rule as a caution when cautions are on, still without denying', async () => {
    vi.stubEnv('AUDREY_RULE_ENFORCEMENT', '');
    vi.stubEnv('AUDREY_GUARD_CAUTIONS', 'on');
    const answer = await propose('npm publish');
    expect(answer.permissionDecision).toBeUndefined();
    expect(answer.additionalContext).toContain('must_follow (medium)');
    expect(answer.additionalContext).toContain(JSON.stringify(RULE));
  });

  it('lists the rule as advice until the setting is on', () => {
    const list = () => rulesCommand(audrey, [], { cwd: PROJECT, canRemove: false });
    vi.stubEnv('AUDREY_RULE_ENFORCEMENT', '');
    expect(list()).toContain('advice only until AUDREY_RULE_ENFORCEMENT=on');
    vi.stubEnv('AUDREY_RULE_ENFORCEMENT', 'on');
    expect(list()).toContain('held against actions it names');
  });

  it('denies the same action once the setting is on', async () => {
    vi.stubEnv('AUDREY_RULE_ENFORCEMENT', 'on');
    const answer = await propose('npm publish');
    expect(answer.permissionDecision).toBe('deny');
    expect((await propose('npm run build')).permissionDecision).toBeUndefined();
  });
});
