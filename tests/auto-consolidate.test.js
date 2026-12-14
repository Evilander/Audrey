import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Audrey } from '../dist/src/index.js';
import { existsSync, rmSync } from 'node:fs';

const TEST_DIR = './test-auto-consolidate';

describe('auto-consolidation', () => {
  let audrey;

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    audrey = new Audrey({
      dataDir: TEST_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    audrey.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('runs consolidation on interval', async () => {
    vi.useFakeTimers();
    const consolidateSpy = vi.spyOn(audrey, 'consolidate');
    audrey.startAutoConsolidate(1000);

    await vi.advanceTimersByTimeAsync(3500);

    expect(consolidateSpy).toHaveBeenCalledTimes(3);
    audrey.stopAutoConsolidate();
    vi.useRealTimers();
  });

  it('stopAutoConsolidate stops the interval', async () => {
    vi.useFakeTimers();
    const consolidateSpy = vi.spyOn(audrey, 'consolidate');
    audrey.startAutoConsolidate(1000);

    await vi.advanceTimersByTimeAsync(1500);
    audrey.stopAutoConsolidate();
    await vi.advanceTimersByTimeAsync(3000);

    expect(consolidateSpy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('close() stops auto-consolidation', async () => {
    vi.useFakeTimers();
    const consolidateSpy = vi.spyOn(audrey, 'consolidate');
    audrey.startAutoConsolidate(1000);

    await vi.advanceTimersByTimeAsync(1500);
    audrey.close();
    await vi.advanceTimersByTimeAsync(3000);

    expect(consolidateSpy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('emits consolidation events from auto-consolidate', async () => {
    vi.useFakeTimers();
    const events = [];
    audrey.on('consolidation', e => events.push(e));
    audrey.startAutoConsolidate(1000);

    await vi.advanceTimersByTimeAsync(1500);

    expect(events.length).toBe(1);
    audrey.stopAutoConsolidate();
    vi.useRealTimers();
  });

  it('throws if interval is too small', () => {
    expect(() => audrey.startAutoConsolidate(500)).toThrow();
  });

  it.each([NaN, Infinity, 2 ** 31])(
    'rejects an interval that would fire every millisecond (%s)',
    interval => {
      expect(() => audrey.startAutoConsolidate(interval)).toThrow(/interval/);
    },
  );

  it('skips overlapping ticks and waits for the in-flight run on shutdown', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers();
    const run = vi.spyOn(audrey, 'consolidate').mockReturnValue(gate.promise);
    audrey.startAutoConsolidate(1000);
    await vi.advanceTimersByTimeAsync(3000);
    const close = audrey.closeAsync();
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(audrey.db.open).toBe(true);
    gate.resolve({});
    await close;
    expect(audrey.db.open).toBe(false);
  });

  it('reports provider failures without an error listener and retries on the next tick', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = vi.spyOn(audrey, 'consolidate').mockRejectedValueOnce(new Error('offline'));
    audrey.startAutoConsolidate(1000);
    await vi.advanceTimersByTimeAsync(2100);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('offline'));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('throws if already running', () => {
    audrey.startAutoConsolidate(1000);
    expect(() => audrey.startAutoConsolidate(1000)).toThrow('already running');
  });
});
