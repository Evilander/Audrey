import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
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
});
