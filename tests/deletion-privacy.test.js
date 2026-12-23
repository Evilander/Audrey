import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';
import { deleteEventsBefore } from '../dist/src/events.js';

const TEST_DIR = './test-deletion-privacy-data';
const IMPORT_DIR = './test-deletion-privacy-import';
const PROJECT = resolve(TEST_DIR, 'project');
const PRIVATE_NOTE = 'MARIGOLD-7 invoice for Ada Sample, ledger row 2096';

function openStore(dataDir) {
  return new Audrey({
    dataDir,
    agent: 'claude-code',
    embedding: { provider: 'mock', dimensions: 8 },
  });
}

/** Every stored value outside the vector tables, as one searchable string. */
function storedText(audrey) {
  const tables = audrey.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'vec_%' AND name NOT LIKE 'fts_%_%'",
    )
    .all();
  return tables
    .map(
      ({ name }) => `${name}: ${JSON.stringify(audrey.db.prepare(`SELECT * FROM ${name}`).all())}`,
    )
    .join('\n');
}

describe('deleting a memory', () => {
  let audrey;

  const hook = (event, overrides = {}) =>
    runAutopilotHook(
      audrey,
      { hook_event_name: event, session_id: 'session-1', cwd: PROJECT, ...overrides },
      { host: 'claude-code' },
    );

  async function failingCommand(command, error, overrides = {}) {
    const call = {
      tool_name: 'Bash',
      tool_input: { command },
      tool_use_id: `use-${command}`,
      ...overrides,
    };
    await hook('PreToolUse', call);
    return hook('PostToolUseFailure', { ...call, error });
  }

  const nextSession = async (session = 'session-2') =>
    JSON.stringify((await hook('SessionStart', { session_id: session })).output);

  const eventRows = () =>
    audrey.db.prepare('SELECT * FROM memory_events ORDER BY created_at, id').all();

  /** Records an event and returns a function that reads it back. */
  function recordEvent(errorSummary, metadata = {}) {
    const { event } = audrey.observeTool({
      event: 'PostToolUseFailure',
      tool: 'Bash',
      outcome: 'failed',
      errorSummary,
      metadata,
    });
    return () => {
      const row = audrey.db.prepare('SELECT * FROM memory_events WHERE id = ?').get(event.id);
      return { error: row.error_summary, metadata: JSON.parse(row.metadata) };
    };
  }

  const retire = id =>
    audrey.db.prepare("UPDATE episodes SET superseded_by = 'forgotten' WHERE id = ?").run(id);

  async function consolidate(contents, principle) {
    const ids = [];
    for (const content of contents) {
      ids.push(await audrey.encode({ content, source: 'direct-observation' }));
    }
    await audrey.waitForIdle();
    await audrey.consolidate({
      minClusterSize: contents.length,
      similarityThreshold: -1,
      ...(principle ? { extractPrinciple: () => ({ content: principle, type: 'semantic' }) } : {}),
    });
    return { ids, semantic: audrey.db.prepare('SELECT * FROM semantics').get() };
  }

  beforeEach(() => {
    vi.stubEnv('AUDREY_PACKET_MODE', 'always');
    for (const dir of [TEST_DIR, IMPORT_DIR]) rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(PROJECT, '.git'), { recursive: true });
    audrey = openStore(TEST_DIR);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await audrey.closeAsync();
    for (const dir of [TEST_DIR, IMPORT_DIR]) rmSync(dir, { recursive: true, force: true });
  });

  describe('purge', () => {
    it('removes a failure from the event log, so the next session is not told it', async () => {
      const { learnedFailureId } = await failingCommand(
        './report.sh',
        `Exit code 1\n${PRIVATE_NOTE}`,
      );
      expect(await nextSession()).toContain('MARIGOLD-7');

      audrey.forget(learnedFailureId, { purge: true });

      expect(storedText(audrey)).not.toContain('MARIGOLD-7');
      expect(await nextSession('session-3')).not.toContain('MARIGOLD-7');
      // The event is still there to say the command ran and failed.
      const failed = eventRows().filter(row => row.outcome === 'failed');
      expect(failed).toHaveLength(1);
      expect(failed[0].error_summary).toBeNull();
      expect(failed[0].receipt_id).toBeTruthy();
      expect(failed[0].action_key).toMatch(/^[a-f0-9]{64}$/);
    });

    it('clears the same failure recorded again, which shares one memory', async () => {
      const first = await failingCommand('./report.sh', 'Exit code 1\nPIN 2096');
      const second = await failingCommand('./report.sh', 'Exit code 1\nPIN 2096', {
        tool_use_id: 'use-again',
      });
      expect(second.learnedFailureId).toBe(first.learnedFailureId);

      audrey.forget(first.learnedFailureId, { purge: true });

      expect(storedText(audrey)).not.toContain('PIN 2096');
    });

    it('keeps the rest of an event that also holds other content', async () => {
      const id = await audrey.encode({ content: PRIVATE_NOTE, source: 'told-by-user' });
      audrey.observeTool({
        event: 'PostToolUseFailure',
        tool: 'Bash',
        outcome: 'failed',
        errorSummary: `step 3 of 5 failed for\n  ${PRIVATE_NOTE.replace(' ', '\n')}\nand the queue is paused`,
        metadata: { ticket: 'OPS-12', note: `seen: ${PRIVATE_NOTE}` },
      });

      audrey.forget(id, { purge: true });

      const [event] = eventRows();
      expect(event.error_summary).toBe('step 3 of 5 failed for [REMOVED] and the queue is paused');
      expect(JSON.parse(event.metadata)).toMatchObject({
        ticket: 'OPS-12',
        note: 'seen: [REMOVED]',
      });
    });

    it('clears output excerpts and retained details that quote part of the memory', async () => {
      const id = await audrey.encode({
        content: `Billing note. ${PRIVATE_NOTE}. Call before noon.`,
        source: 'told-by-user',
      });
      audrey.observeTool({
        event: 'PostToolUse',
        tool: 'Bash',
        outcome: 'succeeded',
        output: `${PRIVATE_NOTE}\nsecond line`,
      });
      audrey.observeTool({
        event: 'PostToolUse',
        tool: 'Read',
        outcome: 'succeeded',
        input: { path: 'notes.txt' },
        output: { lines: ['first', PRIVATE_NOTE] },
        retainDetails: true,
      });

      audrey.forget(id, { purge: true });

      expect(storedText(audrey)).not.toContain('MARIGOLD-7');
      expect(JSON.parse(eventRows()[1].metadata)).toMatchObject({
        redacted_input: { path: 'notes.txt' },
        redacted_output: { lines: ['first', '[REMOVED]'] },
      });
    });

    it('clears an excerpt that was cut off partway through the memory', async () => {
      const id = await audrey.encode({ content: PRIVATE_NOTE, source: 'told-by-user' });
      audrey.observeTool({
        event: 'PostToolUse',
        tool: 'Bash',
        outcome: 'succeeded',
        output: `${'x'.repeat(190)} ${PRIVATE_NOTE}`,
      });
      expect(eventRows()[0].metadata).toContain('MARIGOLD-7 invoice');

      audrey.forget(id, { purge: true });

      expect(eventRows()[0].metadata).not.toContain('MARIGOLD-7');
      expect(eventRows()[0].metadata).toContain('xxxx [REMOVED]...[truncated]');
    });

    it('leaves events alone that only share a common phrase', async () => {
      const { learnedFailureId } = await failingCommand('./report.sh', 'Exit code 1');
      await failingCommand('./other.sh', 'Exit code 1');
      audrey.observeTool({
        event: 'PostToolUse',
        tool: 'Bash',
        outcome: 'succeeded',
        output: 'invoice list is empty',
      });

      audrey.forget(learnedFailureId, { purge: true });

      const errors = eventRows().filter(row => row.outcome === 'failed');
      expect(errors.map(row => row.error_summary)).toEqual([null, 'Exit code 1']);
      expect(eventRows().at(-1).metadata).toContain('invoice list is empty');
    });

    it('clears what the source event retained of the command and its output', async () => {
      const { learnedFailureId } = await failingCommand('./report.sh', 'Exit code 1');
      audrey.db
        .prepare(
          `UPDATE memory_events SET metadata = json_set(metadata,
             '$.redacted_input', 'cat private.txt', '$.output_summary', 'row 1', '$.ticket', 'OPS-12')
           WHERE outcome = 'failed'`,
        )
        .run();

      audrey.forget(learnedFailureId, { purge: true });

      const [event] = eventRows().filter(row => row.outcome === 'failed');
      const metadata = JSON.parse(event.metadata);
      expect(metadata).not.toHaveProperty('redacted_input');
      expect(metadata).not.toHaveProperty('output_summary');
      expect(metadata.ticket).toBe('OPS-12');
    });

    it('clears a short error only where the same action failed', async () => {
      const { learnedFailureId } = await failingCommand('./report.sh', 'Killed: 9');
      await failingCommand('./report.sh', 'Killed: 9', { tool_use_id: 'use-again' });
      await failingCommand('./other.sh', 'Killed: 9');

      audrey.forget(learnedFailureId, { purge: true });

      const errors = eventRows().filter(row => row.outcome === 'failed');
      expect(errors.map(row => row.error_summary)).toEqual([null, null, 'Killed: 9']);
    });

    it('removes a short memory only where it stands as whole words', async () => {
      const id = await audrey.encode({ content: 'test run', source: 'told-by-user' });
      const event = recordEvent('the latest runner is missing; a test run was skipped', {
        note: 'contest runner',
      });

      audrey.forget(id, { purge: true });

      expect(event().error).toBe('the latest runner is missing; a [REMOVED] was skipped');
      expect(event().metadata.note).toBe('contest runner');
    });

    it('keeps identifiers and paths that other code reads', async () => {
      const path = '/srv/backups/ledger archive/2026';
      const branch = 'feature/ledger-import-2096';
      const id = await audrey.encode({
        content: `Backups go to ${path} from ${branch} on Fridays.`,
        source: 'told-by-user',
      });
      const event = recordEvent('disk full', { absolute_path: path, branch, note: path });

      audrey.forget(id, { purge: true });

      expect(event().metadata).toMatchObject({ absolute_path: path, branch, note: '[REMOVED]' });
    });

    it.each(['one memory', 'all dead memories'])(
      'clears events that quote a derived memory when purging %s',
      async scope => {
        const principle = 'Check the ledger before replying to billing questions.';
        const { ids } = await consolidate([PRIVATE_NOTE, 'note two', 'note three'], principle);
        const whole = recordEvent(`rule says: ${principle}`);
        const part = recordEvent('Check the ledger before replying');

        if (scope === 'one memory') audrey.forget(ids[0], { purge: true });
        else {
          retire(ids[0]);
          audrey.purge();
        }

        expect(whole().error).toBe('rule says: [REMOVED]');
        // A derived memory also restates episodes that stay, so part of one is
        // not enough to go by.
        expect(part().error).toBe('Check the ledger before replying');
      },
    );

    it('names the other memories that still hold the text', async () => {
      const failures = [];
      for (const command of ['./report.sh', './report.sh --verbose', './other.sh']) {
        const error = command === './other.sh' ? 'no such file' : PRIVATE_NOTE;
        const { learnedFailureId } = await failingCommand(command, `Exit code 1\n${error}`);
        failures.push(learnedFailureId);
      }

      const first = audrey.forget(failures[0], { purge: true });
      expect(first.alsoHeldBy).toEqual([failures[1]]);
      expect(await nextSession()).toContain('MARIGOLD-7');

      const second = audrey.forget(failures[1], { purge: true });
      expect(second).not.toHaveProperty('alsoHeldBy');
      expect(await nextSession('session-3')).not.toContain('MARIGOLD-7');
    });

    it('clears events for everything the bulk purge removes', async () => {
      const { learnedFailureId } = await failingCommand(
        './report.sh',
        `Exit code 1\n${PRIVATE_NOTE}`,
      );
      retire(learnedFailureId);

      expect(audrey.purge().episodes).toBe(1);

      expect(storedText(audrey)).not.toContain('MARIGOLD-7');
      expect(await nextSession()).not.toContain('MARIGOLD-7');
    });

    it('clears text in a bulk purge that a correction still states', async () => {
      const old = await audrey.encode({
        content: 'deploys go through jenkins',
        source: 'told-by-user',
      });
      const correction = await audrey.encode({
        content: 'deploys go through jenkins and then argo',
        source: 'told-by-user',
        supersedes: old,
      });
      const event = recordEvent('policy: deploys go through jenkins and then argo, not kubectl');

      expect(audrey.purge().episodes).toBe(1);
      expect(event().error).toBe('policy: [REMOVED] and then argo, not kubectl');
      const kept = audrey.db.prepare('SELECT content FROM episodes').all();
      expect(kept).toEqual([{ content: 'deploys go through jenkins and then argo' }]);

      retire(correction);
      audrey.purge();
      expect(event().error).toBe('policy: [REMOVED], not kubectl');
    });

    it('leaves a memory that dies during a bulk purge for the next one', async () => {
      const first = await audrey.encode({ content: PRIVATE_NOTE, source: 'told-by-user' });
      const late = await audrey.encode({
        content: 'TURNSTONE badge numbers for the night shift',
        source: 'told-by-user',
      });
      recordEvent(PRIVATE_NOTE);
      const event = recordEvent('TURNSTONE badge numbers for the night shift');
      retire(first);
      audrey.db.exec(
        `CREATE TRIGGER late AFTER UPDATE ON memory_events BEGIN
           UPDATE episodes SET superseded_by = 'forgotten' WHERE id = '${late}';
         END`,
      );

      expect(audrey.purge().episodes).toBe(1);
      expect(audrey.purge().episodes).toBe(1);

      expect(event().error).toBeNull();
      expect(storedText(audrey)).not.toContain('TURNSTONE');
    });

    it('takes large memories in several passes over the event log', async () => {
      for (let i = 0; i < 12; i++) {
        const content = `note ${i} ${`filler ${i} `.repeat(6000)}`.slice(0, 50_000);
        retire(await audrey.encode({ content, source: 'told-by-user' }));
      }
      const event = recordEvent('note 11 filler 11 filler 11 filler 11');
      const { prepare } = audrey.db;
      let passes = 0;
      audrey.db.prepare = function (sql) {
        if (sql.includes('SELECT rowid AS position')) passes++;
        return prepare.call(this, sql);
      };

      expect(audrey.purge().episodes).toBe(12);

      expect(passes).toBe(2);
      expect(event().error).toBeNull();
    });

    it('changes nothing when the deletion fails', async () => {
      const { learnedFailureId } = await failingCommand(
        './report.sh',
        `Exit code 1\n${PRIVATE_NOTE}`,
      );
      audrey.db.exec(
        "CREATE TRIGGER refuse BEFORE DELETE ON episodes BEGIN SELECT RAISE(ABORT, 'refused'); END",
      );

      expect(() => audrey.forget(learnedFailureId, { purge: true })).toThrow('refused');

      expect(eventRows().some(row => row.error_summary?.includes('MARIGOLD-7'))).toBe(true);
      expect(audrey.deletionLog()).toEqual([]);
    });

    it('overwrites the text in the database file', async () => {
      const ids = [];
      for (let i = 0; i < 120; i++) {
        ids.push(
          await audrey.encode({
            content: `ledger row ${i} TURNSTONE${i} ${'detail '.repeat(40)}`,
            source: 'told-by-user',
          }),
        );
      }
      await audrey.waitForIdle();
      for (const id of ids) audrey.forget(id, { purge: true });
      await audrey.closeAsync();

      for (const file of ['audrey.db', 'audrey.db-wal']) {
        const path = join(TEST_DIR, file);
        if (existsSync(path)) {
          expect(readFileSync(path).toString('latin1').toLowerCase()).not.toContain('turnstone');
        }
      }
    });

    describe('and the write-ahead log', () => {
      const log = () => readFileSync(join(TEST_DIR, 'audrey.db-wal')).toString('latin1');

      it('empties it before returning', async () => {
        const id = await audrey.encode({ content: PRIVATE_NOTE, source: 'told-by-user' });
        await audrey.waitForIdle();
        expect(log()).toContain('MARIGOLD-7');

        audrey.forget(id, { purge: true });

        expect(log()).not.toContain('MARIGOLD-7');
      });

      it('does not wait for a long read, and empties it on a later open', async () => {
        const id = await audrey.encode({ content: PRIVATE_NOTE, source: 'told-by-user' });
        await audrey.waitForIdle();
        const reader = new DatabaseSync(join(TEST_DIR, 'audrey.db'));
        try {
          reader.exec('BEGIN');
          reader.prepare('SELECT COUNT(*) FROM episodes').get();

          const started = performance.now();
          audrey.forget(id, { purge: true });
          expect(performance.now() - started).toBeLessThan(2000);

          // The reader's snapshot still needs these pages.
          await openStore(TEST_DIR).closeAsync();
          expect(log()).toContain('MARIGOLD-7');
          reader.exec('COMMIT');
        } finally {
          reader.close();
        }

        await openStore(TEST_DIR).closeAsync();
        expect(log()).not.toContain('MARIGOLD-7');
        expect(audrey.db.pragma('busy_timeout', { simple: true })).toBe(5000);
      });
    });
  });

  describe('forget', () => {
    it('stops a failure from being shown again and keeps the stored row', async () => {
      const { learnedFailureId } = await failingCommand(
        './report.sh',
        `Exit code 1\n${PRIVATE_NOTE}`,
      );

      audrey.forget(learnedFailureId);

      expect(await nextSession()).not.toContain('MARIGOLD-7');
      const repeat = await hook('PreToolUse', {
        tool_name: 'Bash',
        tool_input: { command: './report.sh' },
        tool_use_id: 'use-repeat',
      });
      expect(JSON.stringify(repeat.output)).not.toContain('MARIGOLD-7');
      expect(
        audrey.db.prepare('SELECT content FROM episodes WHERE id = ?').get(learnedFailureId)
          .content,
      ).toContain('MARIGOLD-7');
    });

    it('leaves the memory out of the impact report', async () => {
      const kept = await audrey.encode({ content: 'kept note', source: 'told-by-user' });
      const forgotten = await audrey.encode({ content: PRIVATE_NOTE, source: 'told-by-user' });
      for (const id of [kept, forgotten]) audrey.validate({ id, outcome: 'used' });
      expect(audrey.impact().topUsed).toHaveLength(2);

      audrey.forget(forgotten);

      const { topUsed, weakest, recentActivity } = audrey.impact();
      for (const list of [topUsed, weakest, recentActivity]) {
        expect(list.map(row => row.id)).toEqual([kept]);
      }
    });

    it('retires a consolidated memory that quotes the forgotten text', async () => {
      const { ids, semantic } = await consolidate([
        PRIVATE_NOTE,
        'other note one',
        'other note two',
      ]);
      expect(semantic.content).toContain('MARIGOLD-7');

      audrey.forget(ids[0]);

      const row = audrey.db.prepare('SELECT state FROM semantics WHERE id = ?').get(semantic.id);
      expect(row.state).toBe('superseded');
      const recalled = await audrey.recall('MARIGOLD-7 invoice', { retrieval: 'keyword' });
      expect(recalled).toHaveLength(0);
      // The other notes can be consolidated again without it.
      expect(
        audrey.db
          .prepare('SELECT consolidated FROM episodes WHERE superseded_by IS NULL')
          .all()
          .map(episode => episode.consolidated),
      ).toEqual([0, 0]);
    });

    it('retires a principle that repeats only the error text', async () => {
      const failures = [];
      for (const command of ['./a.sh', './b.sh', './c.sh']) {
        const error = command === './a.sh' ? PRIVATE_NOTE : `no such host for ${command}`;
        failures.push((await failingCommand(command, error)).learnedFailureId);
      }
      await audrey.waitForIdle();
      await audrey.consolidate({
        minClusterSize: 3,
        similarityThreshold: -1,
        extractPrinciple: () => ({ content: `Watch for "${PRIVATE_NOTE}".`, type: 'procedural' }),
      });

      audrey.forget(failures[0]);

      expect(audrey.db.prepare('SELECT state FROM procedures').get().state).toBe('superseded');
    });

    it('retires a principle that repeats a detail of the forgotten text', async () => {
      const { ids, semantic } = await consolidate(
        [
          'The staging box admin is Ada Sample, badge 77120, and is out on Friday.',
          'staging note two',
          'staging note three',
        ],
        'Staging access goes through Ada Sample, badge 77120.',
      );

      audrey.forget(ids[0]);

      const row = audrey.db.prepare('SELECT state FROM semantics WHERE id = ?').get(semantic.id);
      expect(row.state).toBe('superseded');
      expect(await audrey.recall('Ada Sample badge', { retrieval: 'keyword' })).toEqual([]);
    });

    it.each([
      [
        'a detail another live memory also states',
        ['Ada Sample, badge 77120, runs staging.', 'Ask Ada Sample, badge 77120, first.', 'three'],
        'Staging access goes through Ada Sample, badge 77120.',
      ],
      [
        'letters that are only part of a word',
        ['npm', 'yarn is banned', 'use corepack'],
        'Use pnpm through corepack.',
      ],
    ])('retires a principle that shares %s', async (_name, contents, principle) => {
      const { ids, semantic } = await consolidate(contents, principle);

      audrey.forget(ids[0]);

      const row = audrey.db.prepare('SELECT state FROM semantics WHERE id = ?').get(semantic.id);
      expect(row.state).toBe('superseded');
      // Nothing else is lost: the evidence that stays is consolidated anew.
      const waiting = audrey.db
        .prepare('SELECT id FROM episodes WHERE superseded_by IS NULL AND consolidated = 0')
        .all();
      expect(waiting.map(episode => episode.id)).toEqual(ids.slice(1));
    });

    it('retires a principle in its own words, and leaves one with other evidence', async () => {
      const { ids, semantic } = await consolidate(
        [PRIVATE_NOTE, 'other note one', 'other note two'],
        'Check the ledger before replying to billing questions.',
      );
      const unrelated = await audrey.encode({ content: 'desk note', source: 'told-by-user' });
      const state = () =>
        audrey.db.prepare('SELECT state FROM semantics WHERE id = ?').get(semantic.id).state;

      audrey.forget(unrelated);
      expect(state()).toBe('active');
      audrey.forget(ids[0]);
      expect(state()).toBe('superseded');
    });
  });

  describe('the deletion log', () => {
    it('records what was deleted, how and when, without the text', async () => {
      const before = new Date().toISOString();
      const forgotten = await audrey.encode({
        content: `${PRIVATE_NOTE} one`,
        source: 'told-by-user',
      });
      audrey.forget(forgotten);
      const { learnedFailureId } = await failingCommand(
        './report.sh',
        `Exit code 1\n${PRIVATE_NOTE}`,
      );
      audrey.forget(learnedFailureId, { purge: true });

      expect(audrey.deletionLog({ memoryId: forgotten })).toEqual([
        {
          id: expect.any(String),
          memory_id: forgotten,
          memory_type: 'episodic',
          agent: 'claude-code',
          kind: 'forget',
          cause_id: null,
          events_cleared: 0,
          deleted_at: expect.any(String),
        },
      ]);
      const [purged] = audrey.deletionLog({ memoryId: learnedFailureId });
      expect(purged).toMatchObject({ kind: 'purge', events_cleared: 1 });
      expect(purged.deleted_at >= before).toBe(true);
      expect(JSON.stringify(audrey.deletionLog())).not.toContain('MARIGOLD-7');
    });

    it('names the episode that took a derived memory with it', async () => {
      const ids = [];
      for (const suffix of ['a', 'b', 'c']) {
        ids.push(await audrey.encode({ content: `note ${suffix}`, source: 'direct-observation' }));
      }
      await audrey.waitForIdle();
      await audrey.consolidate({ minClusterSize: 3, similarityThreshold: -1 });
      const semantic = audrey.db.prepare('SELECT id FROM semantics').get();

      audrey.forget(ids[0], { purge: true });

      expect(audrey.deletionLog({ memoryId: semantic.id })).toEqual([
        expect.objectContaining({ kind: 'purge', memory_type: 'semantic', cause_id: ids[0] }),
      ]);
    });

    it('records a query deletion and a bulk purge', async () => {
      const id = await audrey.encode({ content: 'temporary note', source: 'told-by-user' });
      await audrey.forgetByQuery('temporary note');
      audrey.purge();
      expect(audrey.deletionLog({ memoryId: id }).map(entry => entry.kind)).toEqual([
        'purge',
        'forget',
      ]);
      expect(audrey.deletionLog({ agent: 'someone-else' })).toEqual([]);
    });

    it('outlives event retention and an export', async () => {
      const id = await audrey.encode({ content: 'temporary note', source: 'told-by-user' });
      audrey.forget(id, { purge: true });
      deleteEventsBefore(audrey.db, '2999-01-01T00:00:00.000Z');
      const snapshot = audrey.export();
      expect(snapshot.memoryDeletions).toHaveLength(1);

      const restored = openStore(IMPORT_DIR);
      try {
        await restored.import(snapshot);
        expect(restored.deletionLog()).toEqual(audrey.deletionLog());
      } finally {
        await restored.closeAsync();
      }
    });

    it('imports a snapshot written before the log existed', async () => {
      await audrey.encode({ content: 'kept note', source: 'told-by-user' });
      const snapshot = audrey.export();
      delete snapshot.memoryDeletions;

      const restored = openStore(IMPORT_DIR);
      try {
        await restored.import(snapshot);
        expect(restored.deletionLog()).toEqual([]);
        expect(restored.introspect().episodic).toBe(1);
      } finally {
        await restored.closeAsync();
      }
    });
  });
});
