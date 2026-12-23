import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { closeDatabase, createDatabase, refreshPlannerStatistics } from '../dist/src/db.js';
import { insertEvent } from '../dist/src/events.js';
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
          toolName: 'Bash',
          outcome: i % 50 === 0 ? 'failed' : 'succeeded',
          cwd: `/work/project-${i % 20}`,
          createdAt: new Date(Date.now() - (i / count) * 90 * DAY).toISOString(),
        });
      }
    })();
  }

  const failureWindowPlan = () =>
    db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT DISTINCT cwd FROM memory_events
         WHERE cwd IS NOT NULL AND tool_name IS NOT NULL
           AND outcome IN ('failed', 'succeeded') AND created_at >= ?`,
      )
      .all(new Date(Date.now() - 7 * DAY).toISOString())
      .map(row => row.detail)
      .join('\n');

  beforeEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
    open();
  });

  afterEach(() => {
    closeDatabase(db);
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('lets the seven-day failure window use the time index', () => {
    fillEvents();
    expect(failureWindowPlan()).toContain('idx_memory_events_outcome');

    refreshPlannerStatistics(db, new Date(Date.now() + 2 * DAY));

    expect(failureWindowPlan()).toContain('idx_memory_events_created');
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
