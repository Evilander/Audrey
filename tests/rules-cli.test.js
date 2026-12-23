import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { rulesCommand } from '../dist/mcp-server/rules-cli.js';
import { readStoredDimensions } from '../dist/src/db.js';
import { Audrey } from '../dist/src/index.js';
import { projectNamespace } from '../dist/src/project.js';
import { TRUST_CONTEXT_KEY, USER_VERIFIED_TRUST } from '../dist/src/trust.js';

const TEST_DIR = './test-rules-cli-data';
const PROJECT = resolve(TEST_DIR, 'shop');
const OTHER_PROJECT = resolve(TEST_DIR, 'other');
const CLI = resolve('dist/mcp-server/index.js');

describe('audrey rules', () => {
  let audrey;

  const open = agent =>
    new Audrey({ dataDir: TEST_DIR, agent, embedding: { provider: 'mock', dimensions: 8 } });

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
    for (const project of [PROJECT, OTHER_PROJECT]) {
      mkdirSync(join(project, '.git'), { recursive: true });
    }
    audrey = open('claude-code');
  });

  afterEach(async () => {
    await audrey.closeAsync();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
  });

  const typeRule = (content, { store = audrey, project = PROJECT } = {}) =>
    store.encode({
      content,
      source: 'told-by-user',
      tags: ['must-follow'],
      context: {
        cwd: project,
        projectNamespace: projectNamespace(project),
        [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST,
      },
    });

  const rules = (argv = [], { cwd = PROJECT, canRemove = true } = {}) =>
    rulesCommand(audrey, argv, { cwd, canRemove });

  it('lists the rules of this project, whichever agent holds them', async () => {
    expect(rules()).toMatch(/no must-follow rules/);
    const push = await typeRule('Never push to main.');
    await typeRule('Never publish.', { project: OTHER_PROJECT });
    const codex = open('codex');
    const tabs = await typeRule('Use tabs.', { store: codex });
    await codex.closeAsync();

    const listed = rules();
    expect(listed).toContain('2 must-follow rules');
    expect(listed).toMatch(new RegExp(`${push}.*\n.*agent claude-code; held against`));
    expect(listed).toMatch(new RegExp(`${tabs}.*\n.*agent codex; shown to the agent only`));
    expect(listed).not.toContain('Never publish');
    expect(JSON.parse(rules(['--json']))).toEqual([
      { memory_id: push, content: 'Never push to main.', agent: 'claude-code', enforced: true },
      { memory_id: tabs, content: 'Use tabs.', agent: 'codex', enforced: false },
    ]);
  });

  it('removes a rule, which stops it blocking', async () => {
    const id = await typeRule('Never push to main.');
    const push = () =>
      audrey.beforeAction('git push origin main', { tool: 'Bash', cwd: PROJECT, strict: true });
    expect((await push()).decision).toBe('block');
    expect(rules(['remove', id])).toContain('removed: Never push to main.');
    expect((await push()).decision).toBe('go');
    expect(rules()).toMatch(/no must-follow rules/);
  });

  it('removes nothing but a rule of this project', async () => {
    const elsewhere = await typeRule('Never publish.', { project: OTHER_PROJECT });
    const note = await audrey.encode({ content: 'A note', source: 'direct-observation' });
    for (const id of [elsewhere, note, 'missing']) {
      expect(() => rules(['remove', id])).toThrow(/no must-follow rule/);
    }
    expect(() => rules(['remove'])).toThrow(/Use audrey rules/);
    expect(() => rules(['drop', elsewhere])).toThrow(/Use audrey rules/);
  });

  it('lets no agent remove the rule that stopped it', async () => {
    const id = await typeRule('Never push to main.');
    const run = env =>
      spawnSync(process.execPath, [CLI, 'rules', 'remove', id], {
        cwd: PROJECT,
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_NO_WARNINGS: '1',
          AUDREY_DATA_DIR: resolve(TEST_DIR),
          AUDREY_EMBEDDING_PROVIDER: 'local',
          AUDREY_ENABLE_ADMIN_TOOLS: '',
          ...env,
        },
      });
    // A tool call has no terminal.
    const refused = run();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/needs a person at a terminal/);
    expect(rules()).toContain(id);

    // Nor does a setting the agent can give its own process stand in for one.
    const stillRefused = run({ AUDREY_ENABLE_ADMIN_TOOLS: '1' });
    expect(stillRefused.status).toBe(1);
    expect(stillRefused.stderr).toMatch(/needs a person at a terminal/);
    expect(stillRefused.stderr).not.toMatch(/AUDREY_/);
    expect(rules()).toContain(id);
    // Opening the store for this must not resize its vector index.
    expect(readStoredDimensions(TEST_DIR)).toBe(8);
  });
});
