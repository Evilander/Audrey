import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { closeDatabase, createDatabase, refreshPlannerStatistics } from '../dist/src/db.js';
import { insertEvent, recentFailures } from '../dist/src/events.js';
import { exportMemories } from '../dist/src/export.js';

const TEST_DIR = './test-planner-statistics-data';
const DAY = 24 * 60 * 60 * 1000;

describe('query planner statistics', () => {
  let db;

  const open = () => {
    ({ db } = createDatabase(TEST_DIR, { dimensions: 8 }));
  };
  const refreshedAt = () =>
    db.prepare("SELECT value FROM audrey_config WHERE key = 'planner_statistics_at'").get()?.value;
  const hasStatistics = () =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get());

  // The shape of a real log: 90 days of mostly successful calls, of which
  // the failure window reads the last seven.
  function fillEvents(count = 4000) {
    db.transaction(() => {
      for (let i = 0; i < count; i++) {
        insertEvent(db, {
          eventType: 'PostToolUse',
          source: 'tool-trace',
          actorAgent: i % 4 === 0 ? 'codex' : 'claude-code',
          toolName: 'Bash',
          outcome: i % 50 === 0 ? 'failed' : 'succeeded',
          cwd: `/work/project-${i % 20}`,
          createdAt: new Date(Date.now() - (i / count) * 90 * DAY).toISOString(),
        });
      }
    })();
  }

  // Plans the statements a Guard check runs, as it runs them.
  function failureWindowPlans(actorAgent) {
    const plans = [];
    const recorder = {
      prepare(sql) {
        plans.push(db.prepare(`EXPLAIN QUERY PLAN ${sql}`));
        return db.prepare(sql);
      },
    };
    const since = new Date(Date.now() - 7 * DAY).toISOString();
    const cwd = '/work/project-1';
    recentFailures(recorder, { cwd, since, actorAgent });
    const params = { since, actorAgent, cwd0: cwd };
    return plans.map(plan =>
      plan
        .all(params)
        .map(row => row.detail)
        .find(detail => detail.includes('memory_events')),
    );
  }

  beforeEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
    open();
  });

  afterEach(() => {
    closeDatabase(db);
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it.each([
    ['one agent, as hooks do by default', 'claude-code', 'idx_memory_events_hook_lookup'],
    ['every agent, as shared scope does', undefined, 'idx_memory_events_outcome'],
  ])('lets the seven-day window for %s use the time index', (_name, actorAgent, before) => {
    fillEvents();
    const plans = failureWindowPlans(actorAgent);
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) expect(plan).toContain(before);

    refreshPlannerStatistics(db, new Date(Date.now() + 2 * DAY));

    for (const plan of failureWindowPlans(actorAgent)) {
      expect(plan).toContain('idx_memory_events_created');
    }
  });

  it('leaves the lookup of one tool call on its own index', () => {
    fillEvents();
    refreshPlannerStatistics(db, new Date(Date.now() + 2 * DAY));
    const [{ detail }] = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM memory_events
         WHERE actor_agent = ? AND hook_host = ? AND hook_tool_use_id = ?
           AND session_id = ? AND event_type = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .all('claude-code', 'claude-code', 'use-1', 'session-1', 'PreToolUse');
    expect(detail).toContain('idx_memory_events_hook_lookup');
  });

  it('refreshes them on the first open after a day, and not on the opens between', () => {
    fillEvents(1000);
    closeDatabase(db);
    open();
    // Written when the store was created, which was moments ago.
    expect(hasStatistics()).toBe(false);

    db.prepare("UPDATE audrey_config SET value = ? WHERE key = 'planner_statistics_at'").run(
      new Date(Date.now() - DAY - 1000).toISOString(),
    );
    closeDatabase(db);
    open();

    expect(hasStatistics()).toBe(true);
    expect(Date.now() - Date.parse(refreshedAt())).toBeLessThan(60_000);
  });

  it('does not wait on a timestamp from the future or an unreadable one', () => {
    fillEvents(1000);
    for (const value of [new Date(Date.now() + 30 * DAY).toISOString(), 'not a date']) {
      db.prepare("UPDATE audrey_config SET value = ? WHERE key = 'planner_statistics_at'").run(
        value,
      );
      expect(refreshPlannerStatistics(db)).toBe(true);
      expect(refreshPlannerStatistics(db)).toBe(false);
    }
  });

  it('leaves a small log alone, where every plan is fast', () => {
    fillEvents(999);
    expect(refreshPlannerStatistics(db, new Date(Date.now() + 2 * DAY))).toBe(false);
    expect(hasStatistics()).toBe(false);
  });

  it('stays out of an export, which describes the memory and not this file', () => {
    expect(refreshedAt()).toBeDefined();
    expect(Object.keys(exportMemories(db).config)).not.toContain('planner_statistics_at');
  });
});
