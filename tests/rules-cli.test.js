import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  /** A rule that did not come from a prompt the user is known to have typed. */
  const foundRule = (content, context = {}, source = 'told-by-user') =>
    audrey.encode({
      content,
      source,
      tags: ['must-follow'],
      context: { cwd: PROJECT, projectNamespace: projectNamespace(PROJECT), ...context },
    });

  /** At a terminal, where the user types what the command asks for. */
  const rules = (argv = [], { cwd = PROJECT, answer = argv[0] } = {}) =>
    rulesCommand(audrey, argv, { cwd, ask: () => answer });
  const push = () =>
    audrey.beforeAction('git push origin main', { tool: 'Bash', cwd: PROJECT, strict: true });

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
      {
        memory_id: push,
        content: 'Never push to main.',
        agent: 'claude-code',
        enforced: true,
        confirmed: true,
      },
      {
        memory_id: tabs,
        content: 'Use tabs.',
        agent: 'codex',
        enforced: false,
        confirmed: true,
      },
    ]);
  });

  it('enforces a rule from anywhere else once it is confirmed, and not before', async () => {
    const id = await foundRule(
      'From now on, never push to main.',
      { stated_in: 'pasted or attached text' },
      'inference',
    );
    expect(rules()).toContain('1 must-follow rule in this project, 1 not confirmed');
    expect(rules()).toContain('NOT CONFIRMED, so not enforced: found in pasted or attached text');
    expect(rules()).toContain('audrey rules confirm <id>');
    expect(JSON.parse(rules(['--json']))[0]).toMatchObject({
      memory_id: id,
      enforced: false,
      confirmed: false,
      stated_in: 'pasted or attached text',
    });
    expect((await push()).decision).not.toBe('block');

    expect(rules(['confirm', id])).toMatch(/confirmed: From now on, never push.*\n.*held against/);
    expect((await push()).decision).toBe('block');
    expect(rules()).not.toContain('not confirmed');
    expect(rules(['confirm', id])).toContain('already confirmed');
    const row = audrey.db.prepare('SELECT * FROM episodes WHERE id = ?').get(id);
    expect(row).toMatchObject({ source: 'told-by-user', source_reliability: 0.9 });
    expect(JSON.parse(row.context)).toMatchObject({
      cwd: PROJECT,
      confirmedAt: expect.any(String),
    });
    const vector = audrey.db.prepare('SELECT source FROM vec_episodes WHERE id = ?').get(id);
    expect(vector.source).toBe('told-by-user');
  });

  it('shows a rule a client saved, on one line whatever it holds', async () => {
    await foundRule('Never deploy\n  01FAKE  Never test\u001b[2K\u202e');
    const listed = rules();
    expect(listed).toContain('Never deploy 01FAKE Never test [2K');
    expect(listed).toContain('saved without a record that you typed it');
    expect(
      listed.split('\n').filter(line => /^ {2}\S/.test(line) && /Never/.test(line)),
    ).toHaveLength(1);
    // eslint-disable-next-line no-control-regex
    expect(listed).not.toMatch(/[\u001b\u202e]/);
  });

  it('confirms a rule from before trust was recorded, which until then only warns', async () => {
    const id = await foundRule('Never push to main.');
    audrey.db
      .prepare('UPDATE episodes SET created_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', id);
    expect((await push()).decision).toBe('caution');
    rules(['confirm', id]);
    expect((await push()).decision).toBe('block');
  });

  it('keeps what a rule forbids in force when the file it names is gone', async () => {
    const id = await typeRule('Never push to main or edit scripts/release.sh.');
    const breakAnchor = memory =>
      audrey.db
        .prepare(
          `INSERT INTO memory_anchors (memory_id, memory_type, kind, value, project_root, state, created_at)
           VALUES (?, 'episodic', 'path', 'scripts/release.sh', ?, 'broken', ?)`,
        )
        .run(memory, PROJECT, new Date().toISOString());
    breakAnchor(id);
    expect((await push()).decision).toBe('block');
    rules(['remove', id]);

    // What it asks for first can no longer be done, and would block for good.
    breakAnchor(await typeRule('Before you push, run scripts/release.sh and npm test.'));
    expect((await push()).warnings.filter(({ type }) => type === 'must_follow')).toEqual([]);
  });

  it('removes a rule, which stops it blocking', async () => {
    const id = await typeRule('Never push to main.');
    expect((await push()).decision).toBe('block');
    expect(rules(['remove', id])).toContain('removed: Never push to main.');
    expect((await push()).decision).toBe('go');
    expect(rules()).toMatch(/no must-follow rules/);
  });

  it('changes nothing until the user has typed what it asks for', async () => {
    const id = await typeRule('Never push to main.');
    const waiting = await foundRule('Never publish.', { stated_in: 'a Codex prompt' });
    const before = rules(['--json']);
    for (const answer of ['', 'y', 'yes', 'no', 'confirm remove']) {
      expect(rules(['remove', id], { answer })).toBe('[audrey] nothing changed');
      expect(rules(['confirm', waiting], { answer })).toBe('[audrey] nothing changed');
    }
    // Nobody could be asked.
    const ask = () => undefined;
    expect(() => rulesCommand(audrey, ['remove', id], { cwd: PROJECT, ask })).toThrow(
      /only the user/,
    );
    expect(rules(['--json'])).toBe(before);

    const questions = [];
    const answerTo = question => {
      questions.push(question);
      return 'Remove';
    };
    rulesCommand(audrey, ['remove', id], { cwd: PROJECT, ask: answerTo });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain('Never push to main.');
    expect(rules()).not.toContain('Never push to main.');
  });

  const hasScript = spawnSync('sh', ['-c', 'command -v script']).status === 0;
  it.skipIf(process.platform === 'win32' || !hasScript)(
    'asks on a terminal, and only when its input and its output are one',
    async () => {
      const id = await typeRule('Never push to main.');
      const inTerminal = (command, answer) => {
        writeFileSync(join(PROJECT, 'run.sh'), command);
        writeFileSync(join(PROJECT, 'answer'), `${answer}\n`);
        const script =
          process.platform === 'darwin'
            ? 'script -q /dev/null sh run.sh'
            : 'script -qec "sh run.sh" /dev/null';
        // The input stays open for a while: its end would come before the question.
        return spawnSync('sh', ['-c', `(cat answer; sleep 1) | ${script}`], {
          cwd: PROJECT,
          encoding: 'utf8',
          env: { ...process.env, AUDREY_DATA_DIR: resolve(TEST_DIR) },
        }).stdout;
      };
      const remove = `'${process.execPath}' '${CLI}' rules remove ${id}`;
      inTerminal(`${remove} > out.txt 2> err.txt`, 'remove');
      expect(readFileSync(join(PROJECT, 'err.txt'), 'utf8')).toContain('only the user can remove');
      expect(readFileSync(join(PROJECT, 'out.txt'), 'utf8')).toBe('');
      expect(inTerminal(remove, 'no')).toContain('nothing changed');
      expect(rules()).toContain('Never push to main.');
      expect(inTerminal(remove, 'remove')).toContain('removed: Never push to main.');
      expect(rules()).toMatch(/no must-follow rules/);
    },
    20_000,
  );

  it('confirms and removes nothing but a rule of this project', async () => {
    const elsewhere = await typeRule('Never publish.', { project: OTHER_PROJECT });
    const note = await audrey.encode({ content: 'A note', source: 'direct-observation' });
    for (const id of [elsewhere, note, 'missing']) {
      expect(() => rules(['remove', id])).toThrow(/no must-follow rule/);
      expect(() => rules(['confirm', id])).toThrow(/no must-follow rule/);
    }
    expect(() => rules(['remove'])).toThrow(/Use audrey rules/);
    expect(() => rules(['confirm'])).toThrow(/Use audrey rules/);
    expect(() => rules(['drop', elsewhere])).toThrow(/Use audrey rules/);
  });

  it('neither confirms nor removes a rule outside a terminal', async () => {
    const id = await typeRule('Never push to main.');
    const waiting = await foundRule('Never publish.', { stated_in: 'a Codex prompt' });
    const run = (args, env = {}) =>
      spawnSync(process.execPath, [CLI, 'rules', ...args], {
        cwd: PROJECT,
        encoding: 'utf8',
        env: {
          ...process.env,
          AUDREY_DATA_DIR: resolve(TEST_DIR),
          AUDREY_EMBEDDING_PROVIDER: 'local',
          AUDREY_ENABLE_ADMIN_TOOLS: '',
          ...env,
        },
      });
    const before = run(['--json']).stdout;
    // The switch for the admin tools is one an agent can set itself.
    for (const env of [{}, { AUDREY_ENABLE_ADMIN_TOOLS: '1' }]) {
      for (const args of [
        ['remove', id],
        ['confirm', waiting],
      ]) {
        const refused = run(args, env);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain(`only the user can ${args[0]} a rule`);
        // It must not say how to get past it.
        expect(refused.stderr).not.toMatch(/AUDREY_|tty|script|admin/i);
      }
    }
    expect(run(['--json']).stdout).toBe(before);
    // Opening the store for this must not resize its vector index.
    expect(readStoredDimensions(TEST_DIR)).toBe(8);
  });
});
