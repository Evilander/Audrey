import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';

const TEST_DIR = './test-forget-text-data';
const PROJECT = resolve(TEST_DIR, 'project');
const VAULT = 'The vault code is MARIGOLD-7 and Ada Sample keeps it';
// Any of these left behind is a piece of VAULT. The last two are how the
// keyword index stores the words.
const TRACES = ['marigold', 'ada sample', 'vault code', 'keeps it', 'sampl'];

/** The tables and indexes that hold any of the traces, in any column and any encoding. */
function placesHolding(db, traces = TRACES) {
  const holds = value => {
    if (typeof value !== 'string' && !(value instanceof Uint8Array)) return false;
    const text = Buffer.from(value).toString('latin1').toLowerCase();
    // JSON inside a stored string has its quotes and line breaks escaped.
    const unescaped = text.replace(/\\+[nrt]/g, ' ').replace(/\\/g, '');
    return traces.some(trace => text.includes(trace) || unescaped.includes(trace));
  };
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map(row => row.name);
  const places = names.filter(name =>
    db
      .prepare(`SELECT * FROM "${name}"`)
      .all()
      .some(row => Object.values(row).some(holds)),
  );
  for (const table of ['fts_episodes', 'fts_semantics', 'fts_procedures']) {
    db.exec(`CREATE VIRTUAL TABLE temp.words USING fts5vocab('main', '${table}', 'row')`);
    const terms = db.prepare('SELECT term FROM temp.words').all();
    if (terms.some(({ term }) => holds(term))) places.push(`${table} words`);
    db.exec('DROP TABLE temp.words');
  }
  return places;
}

function filesHolding(traces = TRACES) {
  return ['audrey.db', 'audrey.db-wal'].filter(file => {
    const path = join(TEST_DIR, file);
    if (!existsSync(path)) return false;
    const bytes = readFileSync(path).toString('latin1').toLowerCase();
    return traces.some(trace => bytes.includes(trace));
  });
}

describe('text of a deleted memory', () => {
  let audrey;

  const note = (content, extra = {}) =>
    audrey.encode({ content, source: 'told-by-user', ...extra });

  const hook = (event, overrides = {}) =>
    runAutopilotHook(
      audrey,
      { hook_event_name: event, session_id: 'session-1', cwd: PROJECT, ...overrides },
      { host: 'claude-code' },
    );

  /** Records an event and returns a function that reads it back. */
  function recordEvent(errorSummary, extra = {}) {
    const { event } = audrey.observeTool({
      event: 'PostToolUseFailure',
      tool: 'Bash',
      outcome: 'failed',
      errorSummary,
      ...extra,
    });
    return () => {
      const row = audrey.db.prepare('SELECT * FROM memory_events WHERE id = ?').get(event.id);
      return { ...row, metadata: JSON.parse(row.metadata) };
    };
  }

  const recordOutput = output =>
    recordEvent(undefined, { event: 'PostToolUse', outcome: 'succeeded', output });

  async function consolidate(contents, principle, type = 'semantic') {
    const ids = [];
    for (const content of contents) {
      ids.push(await audrey.encode({ content, source: 'direct-observation' }));
    }
    await audrey.waitForIdle();
    await audrey.consolidate({
      minClusterSize: contents.length,
      similarityThreshold: -1,
      ...(principle ? { extractPrinciple: () => ({ content: principle, type }) } : {}),
    });
    const table = type === 'semantic' ? 'semantics' : 'procedures';
    const derived = audrey.db.prepare(`SELECT * FROM ${table} ORDER BY id DESC LIMIT 1`).get();
    return { ids, derived };
  }

  const stateOf = id =>
    audrey.db.prepare('SELECT state FROM semantics WHERE id = ?').get(id)?.state;
  const isLive = id =>
    audrey.db.prepare('SELECT superseded_by FROM episodes WHERE id = ?').get(id)?.superseded_by ===
    null;

  beforeEach(() => {
    vi.stubEnv('AUDREY_PACKET_MODE', 'always');
    vi.stubEnv('AUDREY_GUARD_CAUTIONS', '1');
    rmSync(TEST_DIR, { recursive: true, force: true });
    mkdirSync(join(PROJECT, '.git'), { recursive: true });
    audrey = new Audrey({
      dataDir: TEST_DIR,
      agent: 'claude-code',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await audrey.closeAsync();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  describe.each([
    ['by id', id => audrey.forget(id, { purge: true })],
    [
      'by query',
      id => {
        const { content } = audrey.db.prepare('SELECT content FROM episodes WHERE id = ?').get(id);
        return audrey.forgetByQuery(content, { minSimilarity: 0.95, purge: true });
      },
    ],
    [
      'in bulk',
      id => {
        const result = audrey.forget(id);
        audrey.purge();
        return result;
      },
    ],
  ])('purged %s', (_scope, purge) => {
    it('is gone from every table, index and file once the last memory that holds it is', async () => {
      const { ids, derived } = await consolidate([VAULT, 'note two', 'note three']);
      expect(derived.content).toContain(VAULT);
      const second = await note(`Reminder: ${VAULT}!`);
      const mixed = recordEvent(`step 3 of 5 failed: ${VAULT}\nqueue paused`, {
        metadata: { ticket: 'OPS-12', note: `seen: ${VAULT}` },
      });
      const nested = recordOutput({ stdout: `checked\n"${VAULT}"\ndone` });
      const foreign = recordEvent(VAULT, { actorAgent: 'codex' });
      await audrey.waitForIdle();

      const first = await purge(ids[0]);

      expect(first.alsoHeldBy).toEqual([second]);
      expect(stateOf(derived.id)).toBeUndefined();
      expect(mixed()).toMatchObject({
        error_summary: 'step 3 of 5 failed: [REMOVED] queue paused',
        metadata: { ticket: 'OPS-12', note: 'seen: [REMOVED]' },
      });
      expect(nested().metadata.output_summary).toBe('{"stdout":"checked "[REMOVED]" done"}');
      expect(foreign().error_summary).toBeNull();
      // What is left is the second memory and its own index entries.
      expect(placesHolding(audrey.db).filter(name => !name.startsWith('fts_'))).toEqual([
        'episodes',
      ]);

      const last = await purge(second);

      expect(last).not.toHaveProperty('alsoHeldBy');
      expect(placesHolding(audrey.db)).toEqual([]);
      for (const id of ids.slice(1)) expect(isLive(id)).toBe(true);
      await audrey.closeAsync();
      expect(filesHolding()).toEqual([]);
    });
  });

  describe('in the event log', () => {
    it.each([
      ['a short memory', 'PIN 209', 'gate says PIN 209 is wrong', 'gate says [REMOVED] is wrong'],
      ['a memory of one word', 'npm', 'pnpm works, npm does not', 'pnpm works, [REMOVED] does not'],
      [
        'the memory without its full stop',
        'Use the blue door.',
        'sign: use the blue door, please',
        'sign: [REMOVED], please',
      ],
      [
        'one sentence of a longer memory',
        `Billing note. ${VAULT}. Call before noon.`,
        `gate said "${VAULT}" twice`,
        'gate said "[REMOVED]" twice',
      ],
    ])('is taken out of other content when it is %s', async (_name, content, error, left) => {
      const id = await note(content);
      const event = recordEvent(error);

      audrey.forget(id, { purge: true });

      expect(event().error_summary).toBe(left);
    });

    it('is recognised where a field was cut off after its first words', async () => {
      const id = await note(VAULT);
      const event = recordOutput(`${'x'.repeat(213)} ${VAULT}`);
      expect(event().metadata.output_summary).toMatch(/The vault co\S*\[truncated\]$/);

      audrey.forget(id, { purge: true });

      expect(event().metadata.output_summary).toMatch(/xx \[REMOVED\]\.\.\.\[truncated\]$/);
    });

    it('does not count for a cut-off word that any text can end in', async () => {
      const id = await note('Deployment steps are in the wiki');
      const event = recordOutput(`${'x'.repeat(216)} deployment is done and there is more`);
      const before = event();
      expect(before.metadata.output_summary).toMatch(/x deployme\S*\[truncated\]$/);

      audrey.forget(id, { purge: true });

      expect(event()).toEqual(before);
    });

    it('is recognised as a number or code printed on its own', async () => {
      const id = await note('The gate opens with 77120, and the job is done.');
      const code = recordOutput('77120');
      const word = recordOutput('done');

      audrey.forget(id, { purge: true });

      expect(code().metadata.output_summary).toBe('[REMOVED]');
      expect(word().metadata.output_summary).toBe('done');
    });

    it('is recognised in a short error of another command when it holds a number', async () => {
      const fail = async (command, error) => {
        const call = { tool_name: 'Bash', tool_input: { command }, tool_use_id: `use-${command}` };
        await hook('PreToolUse', call);
        return (await hook('PostToolUseFailure', { ...call, error })).learnedFailureId;
      };
      const id = await fail('./report.sh', 'PIN 2096');
      const other = await fail('./other.sh', 'PIN 2096');
      const errors = () =>
        audrey.db
          .prepare("SELECT error_summary FROM memory_events WHERE outcome = 'failed'")
          .all()
          .map(row => row.error_summary);
      expect(errors()).toEqual(['PIN 2096', 'PIN 2096']);

      const result = audrey.forget(id, { purge: true });

      expect(errors()).toEqual([null, null]);
      expect(result.alsoHeldBy).toEqual([other]);
    });

    it('does not count for text that only looks alike', async () => {
      const kept = [
        'the vault is closed and the code review waits',
        'Ada Lovelace keeps items in the archive',
        'cannot find module marigold',
        `${'y'.repeat(222)} The build failed in the second step of the job`,
        'the word removed was removed',
      ];
      const events = kept.map(text => [recordEvent(text), recordOutput(text)]);
      const before = events.map(pair => pair.map(read => read()));

      audrey.forget(await note(VAULT), { purge: true });
      audrey.forget(await note('The runner needs a restart'), { purge: true });

      expect(events.map(pair => pair.map(read => read()))).toEqual(before);
    });

    it('is taken out of a directory only when it is the whole memory', async () => {
      const directory = '/srv/clients/ada-sample-2096';
      const mention = await note(`Invoices live in ${directory} until March.`);
      const whole = await note(directory);
      const event = recordEvent('disk full', { cwd: `${directory}/drafts` });
      const other = recordEvent('disk full', { cwd: '/srv/clients/other' });

      audrey.forget(mention, { purge: true });
      expect(event().cwd).toBe(`${directory}/drafts`);

      audrey.forget(whole, { purge: true });
      expect(event().cwd).toBe('[REMOVED]');
      expect(other().cwd).toBe('/srv/clients/other');
    });

    it('goes even though a live memory also states it, and so does the rest with that one', async () => {
      const old = await note('deploys go through jenkins');
      const correction = await note('Mind that deploys go through jenkins and then argo', {
        supersedes: old,
      });
      const event = recordEvent(
        'policy: mind that deploys go through jenkins and then argo, not kubectl',
      );

      audrey.purge();
      expect(event().error_summary).toBe('policy: mind that [REMOVED] and then argo, not kubectl');
      expect(isLive(correction)).toBe(true);

      audrey.forget(correction, { purge: true });
      expect(event().error_summary).toBe('policy: [REMOVED], not kubectl');
    });

    it('goes whole when memories that overlap in it are purged together', async () => {
      const ids = [
        await note('go through jenkins'),
        await note('deploys go through jenkins and then argo'),
        await note('jenkins and then argo on Fridays'),
      ];
      const event = recordEvent(
        'policy: deploys go through jenkins and then argo on Fridays, not kubectl',
      );
      for (const id of ids) audrey.forget(id);
      audrey.purge();

      expect(event().error_summary).toBe('policy: [REMOVED], not kubectl');
    });

    it('is counted, not named, where another agent holds it', async () => {
      const id = await note(VAULT);
      await note(VAULT, { agent: 'codex' });

      const result = audrey.forget(id, { purge: true });

      expect(result).not.toHaveProperty('alsoHeldBy');
      expect(result.heldByOtherAgents).toBe(1);
    });
  });

  describe('behind a consolidated memory deleted by its own id', () => {
    it('is purged from the sources that state it, and the others are named', async () => {
      const { ids, derived } = await consolidate(
        [
          `${VAULT}. Ask on Mondays.`,
          'Open the vault with MARIGOLD-7',
          'office hours start at nine',
        ],
        `${VAULT}.`,
      );
      const event = recordEvent(`desk said: ${VAULT}`);

      const result = audrey.forget(derived.id, { purge: true });

      expect(result).toEqual({
        id: derived.id,
        type: 'semantic',
        purged: true,
        cascadedEpisodes: 1,
        keptSources: ids.slice(1),
        mayAlsoHold: [ids[1]],
      });
      expect(ids.slice(1).every(isLive)).toBe(true);
      expect(event().error_summary).toBe('desk said: [REMOVED]');
      expect(audrey.deletionLog({ memoryId: ids[0] })).toMatchObject([
        { kind: 'purge', cause_id: derived.id },
      ]);
    });

    it('is purged from a source that was forgotten before', async () => {
      const { ids, derived } = await consolidate([VAULT, 'note two', 'note three']);
      audrey.forget(ids[0]);
      expect(placesHolding(audrey.db)).toContain('episodes');

      audrey.forget(derived.id, { purge: true });

      expect(placesHolding(audrey.db)).toEqual([]);
    });

    it('goes from events in part when it was forgotten and the store is purged', async () => {
      const { derived } = await consolidate(
        ['one', 'two', 'three'],
        'Open the vault from the back. Ask Ada Sample for the key.',
      );
      audrey.forget(derived.id);
      const event = recordEvent('desk said: open the vault from the back, thanks');

      audrey.purge();

      expect(event().error_summary).toBe('desk said: [REMOVED], thanks');
    });

    it('is gone from the store when the sources are quoted in it', async () => {
      const { derived } = await consolidate([VAULT, 'note two', 'note three']);
      recordEvent(`desk said: ${VAULT}`);
      const kept = await note('the desk opens at nine');

      const result = audrey.forget(derived.id, { purge: true });

      expect(result.cascadedEpisodes).toBe(3);
      expect(placesHolding(audrey.db)).toEqual([]);
      expect(isLive(kept)).toBe(true);
    });

    it('does not take sources that only name the same tool', async () => {
      const { ids, derived } = await consolidate(
        [
          'python3 is missing on the build host',
          'the installer wants python3 and utf8 names',
          'macOS ships its own interpreter',
        ],
        'Install python3 before anything else.',
      );

      const result = audrey.forget(derived.id, { purge: true });

      expect(result.keptSources).toEqual(ids);
      expect(ids.every(isLive)).toBe(true);
    });

    it('is not consolidated again from the sources that stay', async () => {
      const { ids, derived } = await consolidate(
        ['the desk opens at nine', 'the desk shuts at five', 'the desk is by the door'],
        'Visit during office hours.',
      );

      const result = audrey.forget(derived.id, { purge: true });
      await audrey.consolidate({ minClusterSize: 2, similarityThreshold: -1 });

      expect(result.keptSources).toEqual(ids);
      expect(audrey.introspect().semantic).toBe(0);
    });

    it('is hidden with the sources that state it on a forget', async () => {
      const { ids, derived } = await consolidate([VAULT, 'note two', 'note three']);
      const event = recordEvent(VAULT);

      const result = audrey.forget(derived.id);

      expect(result).toEqual({
        id: derived.id,
        type: 'semantic',
        purged: false,
        cascadedEpisodes: 3,
      });
      expect(event().error_summary).toBeNull();
      expect(await audrey.recall('vault code', { retrieval: 'keyword' })).toEqual([]);
      const stored = audrey.db.prepare('SELECT content FROM episodes WHERE id = ?').get(ids[0]);
      expect(stored.content).toBe(VAULT);
    });

    it('takes a memory with many sources in several turns', async () => {
      const contents = Array.from({ length: 130 }, (_, i) => `ledger row ${i} MARIGOLD-${i}`);
      const { derived } = await consolidate(contents);
      const events = contents.map(content => recordEvent(`saw ${content}`));
      const gaps = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');

      const result = audrey.forget(derived.id, { purge: true });

      expect(result.cascadedEpisodes).toBe(130);
      expect(gaps.mock.calls.length).toBeGreaterThan(1);
      expect(events.every(event => event().error_summary === 'saw [REMOVED]')).toBe(true);
      expect(placesHolding(audrey.db)).toEqual([]);
      expect(audrey.deletionLog({ limit: 1000 })).toHaveLength(131);
    });
  });

  describe('in hidden rows', () => {
    it('goes with a purge of a later copy', async () => {
      audrey.forget(await note(VAULT));
      const again = await note(VAULT);

      const result = audrey.forget(again, { purge: true });

      expect(result.cascadedEpisodes).toBe(1);
      expect(result).not.toHaveProperty('alsoHeldBy');
      expect(placesHolding(audrey.db)).toEqual([]);
    });

    it('goes with a purge of the correction that replaced it', async () => {
      const first = await note('Ada Sample keeps the vault code');
      const second = await note('Ada Sample keeps the vault code, MARIGOLD-7', {
        supersedes: first,
      });
      const third = await note('Ada Sample keeps it: MARIGOLD-7, changed in May', {
        supersedes: second,
      });

      audrey.forget(third, { purge: true });

      expect(placesHolding(audrey.db)).toEqual([]);
    });

    it('stays, and is named, when it is only part of another hidden memory', async () => {
      const hidden = await note('the PIN 209 note from last year');
      audrey.forget(hidden);

      const result = audrey.forget(await note('PIN 209'), { purge: true });

      expect(result.alsoHeldBy).toEqual([hidden]);
    });

    it('can be purged again after a purge of many copies that stopped', async () => {
      const copies = [];
      for (let i = 0; i < 60; i++) copies.push(await note(VAULT));
      for (const copy of copies) audrey.forget(copy);
      const id = await note(VAULT);
      audrey.db.exec(
        `CREATE TRIGGER refuse BEFORE DELETE ON episodes WHEN OLD.id = '${copies.at(-1)}'
         BEGIN SELECT RAISE(ABORT, 'refused'); END`,
      );
      vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');

      expect(() => audrey.forget(id, { purge: true })).toThrow('refused');
      expect(isLive(id)).toBe(true);

      audrey.db.exec('DROP TRIGGER refuse');
      audrey.forget(id, { purge: true });
      expect(placesHolding(audrey.db)).toEqual([]);
    });

    it('leaves unrelated hidden memories where they are', async () => {
      const hidden = await note('the desk opens at nine');
      audrey.forget(hidden);

      audrey.forget(await note(VAULT), { purge: true });

      expect(audrey.db.prepare('SELECT id FROM episodes').all()).toEqual([{ id: hidden }]);
    });
  });

  describe('after a forget', () => {
    /** Everything that hands memory text to an agent or a person. */
    async function shown() {
      const query = 'vault code MARIGOLD-7 Ada Sample';
      const command = './open-vault.sh';
      const call = {
        tool_name: 'Bash',
        tool_input: { command },
        tool_use_id: `use-${Math.random()}`,
      };
      const outputs = {
        hybrid: await audrey.recall(query),
        vector: await audrey.recall(query, { retrieval: 'vector' }),
        keyword: await audrey.recall(query, { retrieval: 'keyword', includeDormant: true }),
        capsule: await audrey.capsule(query),
        greeting: await audrey.greeting({ context: query }),
        preflight: await audrey.preflight(command, { tool: 'Bash', includeCapsule: true }),
        reflexes: await audrey.reflexes(command, { tool: 'Bash' }),
        guard: await audrey.beforeAction(command, { tool: 'Bash', command }),
        failures: audrey.recentFailures(),
        impact: audrey.impact({ scope: 'shared', limit: 50 }),
        promote: await audrey.promote({ dryRun: true, minEvidence: 1, allProjects: true }),
        status: audrey.memoryStatus(),
        sessionStart: await hook('SessionStart', { session_id: `s-${Math.random()}` }),
        prompt: await hook('UserPromptSubmit', { prompt: query, session_id: `s-${Math.random()}` }),
        toolUse: await hook('PreToolUse', call),
      };
      return Object.keys(outputs).filter(name => {
        const text = JSON.stringify(outputs[name]).replaceAll(query, '').toLowerCase();
        return TRACES.slice(0, 3).some(trace => text.includes(trace));
      });
    }

    async function failingCommand() {
      const call = {
        tool_name: 'Bash',
        tool_input: { command: './open-vault.sh' },
        tool_use_id: 'use-1',
      };
      await hook('PreToolUse', call);
      return (await hook('PostToolUseFailure', { ...call, error: `Exit code 1\n${VAULT}` }))
        .learnedFailureId;
    }

    it.each([
      ['a note', async () => note(VAULT)],
      ['a recorded failure', failingCommand],
      [
        'a consolidated memory',
        async () => (await consolidate([VAULT, 'two', 'three'])).derived.id,
      ],
      [
        'a source of a principle that repeats it',
        async () => (await consolidate([VAULT, 'two', 'three'], `Remember: ${VAULT}`)).ids[0],
      ],
      [
        'a source of a procedure that repeats it',
        async () =>
          (await consolidate([VAULT, 'two', 'three'], `Remember: ${VAULT}`, 'procedural')).ids[0],
      ],
    ])('no hook, tool or report shows it: %s', async (_name, save) => {
      const id = await save();
      audrey.validate({ id, outcome: 'used' });
      await audrey.waitForIdle();
      expect((await shown()).length).toBeGreaterThan(1);

      audrey.forget(id);

      expect(await shown()).toEqual([]);
      await audrey.dream({ minClusterSize: 2, similarityThreshold: -1 });
      expect(await shown()).toEqual([]);
    });

    it('settling an old contradiction again does not bring it back', async () => {
      const { derived } = await consolidate(['one', 'two', 'three'], VAULT);
      const rival = await note('The vault has no code');
      audrey.db
        .prepare(
          `INSERT INTO contradictions
             (id, claim_a_id, claim_a_type, claim_b_id, claim_b_type, state, resolution, created_at)
           VALUES ('c1', ?, 'semantic', ?, 'episodic', 'resolved', ?, ?)`,
        )
        .run(
          derived.id,
          rival,
          JSON.stringify({ resolution: 'b_wins', explanation: `${VAULT} is out of date` }),
          new Date().toISOString(),
        );
      audrey.db.prepare("UPDATE semantics SET state = 'superseded'").run();
      const judge = vi.fn(async () => ({ resolution: 'a_wins', explanation: 'so it says' }));
      audrey.llmProvider = { json: judge };

      audrey.forget(derived.id);

      await expect(audrey.resolveTruth('c1')).rejects.toThrow('not found');
      expect(judge).not.toHaveBeenCalled();
      expect(stateOf(derived.id)).toBe('superseded');
      expect(placesHolding(audrey.db)).not.toContain('contradictions');
    });

    it('every consolidated memory built from it is hidden and named', async () => {
      const { ids, derived } = await consolidate(
        ['the pin is 209', 'the desk opens at nine', 'bring a badge'],
        'The gate opens for Ada with 209.',
      );
      const event = recordEvent('sign: the gate opens for Ada with 209 (old)');

      const result = audrey.forget(ids[0]);

      expect(result.retired).toEqual([derived.id]);
      expect(event().error_summary).toBe('sign: [REMOVED] (old)');
      expect(stateOf(derived.id)).toBe('superseded');
      expect(await audrey.recall('gate 209', { retrieval: 'keyword' })).toEqual([]);
      // What the others say can still be learned again.
      const waiting = audrey.db
        .prepare('SELECT id FROM episodes WHERE superseded_by IS NULL AND consolidated = 0')
        .all();
      expect(waiting.map(row => row.id)).toEqual(ids.slice(1));
    });

    it('its causal links no longer explain it', async () => {
      const id = await note(VAULT);
      const [cause, effect] = [await note('one'), await note('two')];
      const link = audrey.db.prepare(
        `INSERT INTO causal_links (id, cause_id, effect_id, mechanism, created_at)
         VALUES (?, ?, ?, ?, '2026-01-01')`,
      );
      link.run('from', id, effect, `because ${VAULT}`);
      link.run('to', cause, id, `because ${VAULT}`);
      link.run('other', cause, effect, 'because one comes first');

      audrey.forget(id);

      expect(audrey.db.prepare('SELECT id, mechanism FROM causal_links ORDER BY id').all()).toEqual(
        [
          { id: 'from', mechanism: null },
          { id: 'other', mechanism: 'because one comes first' },
          { id: 'to', mechanism: null },
        ],
      );
    });

    it('a check of the paths that memories name does not print it', async () => {
      writeFileSync(join(PROJECT, 'marigold-7.txt'), 'x');
      const id = await note('The code is in ./marigold-7.txt', { context: { cwd: PROJECT } });
      await audrey.waitForIdle();
      expect(placesHolding(audrey.db)).toContain('memory_anchors');

      audrey.forget(id);
      rmSync(join(PROJECT, 'marigold-7.txt'));

      expect(audrey.ground().newlyBroken).toEqual([]);
    });

    it('the result names rule files that were written from it', async () => {
      const { derived } = await consolidate([VAULT, 'two', 'three'], `Remember: ${VAULT}`);
      const { applied } = await audrey.promote({
        yes: true,
        projectDir: PROJECT,
        minConfidence: 0,
        minEvidence: 1,
        allProjects: true,
      });
      expect(applied).toHaveLength(1);

      const result = audrey.forget(derived.id);

      expect(result.promotedFiles).toEqual([applied[0].absolute_path]);
      expect(existsSync(applied[0].absolute_path)).toBe(true);

      rmSync(applied[0].absolute_path);
      expect(audrey.forget(derived.id, { purge: true })).not.toHaveProperty('promotedFiles');
    });
  });

  describe('and the writer lock', () => {
    /** Runs `act` on a second connection when the next write transaction starts. */
    function beforeNextWrite(act) {
      const { exec } = audrey.db;
      audrey.db.exec = function (sql) {
        if (sql === 'BEGIN IMMEDIATE') {
          audrey.db.exec = exec;
          const other = new DatabaseSync(join(TEST_DIR, 'audrey.db'));
          act(other);
          other.close();
        }
        return exec.call(this, sql);
      };
    }

    it.each([
      ['purge', { purge: true }],
      ['forget', {}],
    ])('a %s reads the event log before taking it', async (_name, options) => {
      const id = await note(VAULT);
      for (let i = 0; i < 300; i++) recordEvent(`failure ${i}`);
      const event = recordEvent(VAULT);
      const { prepare } = audrey.db;
      let locked = 0;
      let free = 0;
      audrey.db.prepare = function (sql) {
        const statement = prepare.call(this, sql);
        if (!sql.includes('rowid AS position')) return statement;
        return {
          all: (...args) => {
            const rows = statement.all(...args);
            if (audrey.db.inTransaction) locked += rows.length;
            else free += rows.length;
            return rows;
          },
        };
      };

      audrey.forget(id, options);

      expect({ locked, free }).toEqual({ locked: 0, free: 301 });
      expect(event().error_summary).toBeNull();
    });

    it('an event logged between the reading and the purge is cleared too', async () => {
      const id = await note(VAULT);
      recordEvent('failure one');
      beforeNextWrite(other =>
        other.exec(
          `INSERT INTO memory_events (id, event_type, source, outcome, error_summary, created_at)
           VALUES ('late', 'PostToolUseFailure', 'tool-trace', 'failed', '${VAULT}', '2026-01-01')`,
        ),
      );

      audrey.forget(id, { purge: true });

      expect(
        audrey.db.prepare("SELECT error_summary FROM memory_events WHERE id = 'late'").get(),
      ).toEqual({ error_summary: null });
      expect(placesHolding(audrey.db)).toEqual([]);
    });

    it('events that were numbered anew in between are all read again', async () => {
      const id = await note(VAULT);
      const events = [recordEvent('failure one'), recordEvent(`gate: ${VAULT}`)];
      beforeNextWrite(other =>
        other.exec(
          `CREATE TEMP TABLE kept AS SELECT * FROM memory_events;
           DELETE FROM memory_events;
           INSERT INTO memory_events (id, event_type, source, outcome, error_summary, created_at)
           VALUES ('late', 'PostToolUseFailure', 'tool-trace', 'failed', '${VAULT}', '2026-01-01');
           INSERT INTO memory_events SELECT * FROM kept;`,
        ),
      );

      audrey.forget(id, { purge: true });

      expect(events.map(event => event().error_summary)).toEqual([
        'failure one',
        'gate: [REMOVED]',
      ]);
      expect(placesHolding(audrey.db)).toEqual([]);
    });

    it('a memory that was changed in between goes as it is now', async () => {
      const id = await note(VAULT);
      const event = recordEvent('gate: the shed code is TURNSTONE-9 today');
      beforeNextWrite(other =>
        other.exec(
          `UPDATE episodes SET content = 'The shed code is TURNSTONE-9' WHERE id = '${id}'`,
        ),
      );

      audrey.forget(id, { purge: true });

      expect(event().error_summary).toBe('gate: [REMOVED] today');
    });

    it('a memory consolidated between the reading and the purge goes too', async () => {
      const id = await note(VAULT);
      const event = recordEvent('they say vaults matter.');
      beforeNextWrite(other =>
        other.exec(
          `INSERT INTO semantics (id, content, agent, state, evidence_episode_ids, created_at)
           VALUES ('late', 'vaults matter', 'claude-code', 'active', '["${id}"]', '2026-01-01')`,
        ),
      );

      const result = audrey.forget(id, { purge: true });

      expect(result.cascadedSemantics).toBe(1);
      expect(stateOf('late')).toBeUndefined();
      expect(event().error_summary).toBe('they say [REMOVED].');
    });

    it('a query that has become ambiguous deletes nothing', async () => {
      const id = await note(VAULT);
      const event = recordEvent(VAULT);
      beforeNextWrite(other =>
        other.exec(
          `INSERT INTO episodes (id, content, agent, source, source_reliability, created_at)
           VALUES ('twin', '${VAULT}', 'claude-code', 'told-by-user', 1, '2026-01-01')`,
        ),
      );

      await expect(audrey.forgetByQuery(VAULT, { purge: true })).resolves.toBeNull();

      expect(isLive(id)).toBe(true);
      expect(event().error_summary).toBe(VAULT);
      expect(audrey.deletionLog()).toEqual([]);
    });

    it('a large purge by query settles what goes before anything does', async () => {
      const contents = Array.from({ length: 120 }, (_, i) => `ledger row ${i} MARIGOLD-${i}`);
      const { derived } = await consolidate(contents, `Ledger: ${contents.join('; ')}`);
      const twin = `INSERT INTO semantics (id, content, agent, state, evidence_episode_ids, created_at)
        SELECT 'twin', content, agent, 'active', '[]', created_at FROM semantics`;
      const episodes = () => audrey.db.prepare('SELECT COUNT(*) AS n FROM episodes').get().n;

      beforeNextWrite(other => other.exec(twin));
      await expect(audrey.forgetByQuery(derived.content, { purge: true })).resolves.toBeNull();
      expect(episodes()).toBe(120);
      expect(audrey.deletionLog()).toEqual([]);

      audrey.db.exec("DELETE FROM semantics WHERE id = 'twin'");
      const wait = vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
        const other = new DatabaseSync(join(TEST_DIR, 'audrey.db'));
        other.exec(twin);
        other.close();
        return 'timed-out';
      });
      const result = await audrey.forgetByQuery(derived.content, { purge: true });

      expect(wait).toHaveBeenCalled();
      expect(result).toMatchObject({ id: derived.id, cascadedEpisodes: 120, alsoHeldBy: ['twin'] });
      expect(episodes()).toBe(0);
    });

    it.each([
      [
        'a consolidated memory',
        async () => {
          const contents = Array.from({ length: 60 }, (_, i) => `ledger row ${i} MARIGOLD-${i}`);
          return (await consolidate(contents, `Ledger: ${contents.join('; ')}`)).derived.id;
        },
      ],
      [
        'a note with many copies',
        async () => {
          for (let i = 0; i < 60; i++) audrey.forget(await note(VAULT));
          return note(VAULT);
        },
      ],
    ])('a large purge reports what went when another process takes %s', async (_name, save) => {
      const id = await save();
      vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
        const other = new DatabaseSync(join(TEST_DIR, 'audrey.db'));
        for (const table of ['semantics', 'episodes']) {
          other.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
        }
        other.close();
        return 'timed-out';
      });

      const result = audrey.forget(id, { purge: true });

      expect(result).toMatchObject({ id, purged: true, cascadedEpisodes: 60 });
    });

    it('a purge by query lets other work run while it reads the event log', async () => {
      await note(VAULT);
      audrey.db.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)
         INSERT INTO memory_events (id, event_type, source, created_at)
         SELECT 'event-' || i, 'PostToolUse', 'tool-trace', '2026-01-01' FROM n`,
      );
      let turns = 0;
      const count = () => {
        turns++;
        next = setImmediate(count);
      };
      let next = setImmediate(count);

      const result = await audrey.forgetByQuery(VAULT, { purge: true });
      clearImmediate(next);

      expect(result.purged).toBe(true);
      expect(turns).toBeGreaterThanOrEqual(2);
    });

    it('another process gets it between the turns of a large purge', async () => {
      const id = await note('npm');
      for (let i = 0; i < 1100; i++) recordEvent(`npm step ${i} failed`);
      const other = new DatabaseSync(join(TEST_DIR, 'audrey.db'));
      other.exec('PRAGMA busy_timeout = 0');
      let writes = 0;
      vi.spyOn(Atomics, 'wait').mockImplementation(() => {
        other.exec('BEGIN IMMEDIATE');
        other.exec('COMMIT');
        writes++;
        return 'timed-out';
      });

      audrey.forget(id, { purge: true });
      other.close();

      expect(writes).toBe(2);
      expect(
        audrey.db
          .prepare("SELECT COUNT(*) AS left FROM memory_events WHERE error_summary LIKE '%npm%'")
          .get().left,
      ).toBe(0);
    });
  });

  describe('in the database file', () => {
    it('is overwritten on pages that a forget had freed', async () => {
      await audrey.closeAsync();
      rmSync(join(TEST_DIR, 'audrey.db'));
      audrey = new Audrey({
        dataDir: TEST_DIR,
        agent: 'claude-code',
        embedding: { provider: 'mock', dimensions: 384 },
      });
      // More than fits on one page, with the text at the end.
      const long = `${'x '.repeat(3000)}${VAULT}`;
      const { ids } = await consolidate(['desk note 0', 'note 1', 'note 2', 'note 3', long]);
      // The principle quotes every note, so it is hidden with any of them.
      audrey.forget(ids[0]);

      audrey.forget(ids[4], { purge: true });

      expect(placesHolding(audrey.db)).toEqual([]);
      await audrey.closeAsync();
      expect(filesHolding()).toEqual([]);
    });

    it('is overwritten on more free pages than one turn takes', async () => {
      const id = await note('temporary note');
      const add = audrey.db.prepare('INSERT INTO audrey_config (key, value) VALUES (?, ?)');
      for (let i = 0; i < 6; i++) add.run(`scratch ${i}`, `${VAULT} `.repeat(20_000));
      audrey.db.exec("DELETE FROM audrey_config WHERE key LIKE 'scratch %'");
      const free = () => Number(audrey.db.pragma('freelist_count', { simple: true }));
      const size = () => Number(audrey.db.pragma('page_count', { simple: true }));
      const [freeBefore, sizeBefore] = [free(), size()];
      expect(freeBefore).toBeGreaterThan(1000);

      audrey.forget(id, { purge: true });

      expect(free()).toBeGreaterThanOrEqual(freeBefore);
      expect(size() - sizeBefore).toBeLessThan(5);
      const fillers = audrey.db.prepare("SELECT key FROM audrey_config WHERE key LIKE '%fill%'");
      expect(fillers.all()).toEqual([]);
      await audrey.closeAsync();
      expect(filesHolding()).toEqual([]);
    });

    it('is no longer padded by a purge that stopped partway', async () => {
      audrey.db.exec(
        "INSERT INTO audrey_config (key, value) VALUES ('free_page_filler:old', zeroblob(9000))",
      );

      audrey.purge();

      const keys = audrey.db.prepare('SELECT key FROM audrey_config').all();
      expect(keys.map(row => row.key)).not.toContain('free_page_filler:old');
    });
  });
});
