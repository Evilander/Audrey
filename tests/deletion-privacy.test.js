import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

  beforeEach(() => {
    for (const dir of [TEST_DIR, IMPORT_DIR]) rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(PROJECT, '.git'), { recursive: true });
    audrey = openStore(TEST_DIR);
  });

  afterEach(async () => {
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

    it('clears events for everything the bulk purge removes', async () => {
      const { learnedFailureId } = await failingCommand(
        './report.sh',
        `Exit code 1\n${PRIVATE_NOTE}`,
      );
      audrey.db
        .prepare("UPDATE episodes SET superseded_by = 'forgotten' WHERE id = ?")
        .run(learnedFailureId);

      expect(audrey.purge().episodes).toBe(1);

      expect(storedText(audrey)).not.toContain('MARIGOLD-7');
      expect(await nextSession()).not.toContain('MARIGOLD-7');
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

    async function consolidate(contents, principle) {
      const ids = [];
      for (const content of contents) {
        ids.push(await audrey.encode({ content, source: 'direct-observation' }));
      }
      await audrey.waitForIdle();
      await audrey.consolidate({
        minClusterSize: contents.length,
        similarityThreshold: -1,
        ...(principle
          ? { extractPrinciple: () => ({ content: principle, type: 'semantic' }) }
          : {}),
      });
      return { ids, semantic: audrey.db.prepare('SELECT * FROM semantics').get() };
    }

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

    it('keeps a principle in its own words until its last evidence is forgotten', async () => {
      const { ids, semantic } = await consolidate(
        [PRIVATE_NOTE, 'other note one', 'other note two'],
        'Check the ledger before replying to billing questions.',
      );
      const state = () =>
        audrey.db.prepare('SELECT state FROM semantics WHERE id = ?').get(semantic.id).state;

      audrey.forget(ids[0]);
      audrey.forget(ids[1]);
      expect(state()).toBe('active');
      audrey.forget(ids[2]);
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
