import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { guardActionKey } from '../dist/src/action-key.js';
import { Audrey, MemoryController } from '../dist/src/index.js';
import { redact } from '../dist/src/redact.js';

const TEST_DIR = './test-action-key-data';

const key = command => guardActionKey({ tool: 'Bash', command, action: command });

// A command that failed, the one that corrects it, and what they look like
// redacted, which is the same.
const CORRECTED = [
  ['mysql -uroot -phunter2x app', 'mysql -uroot -phunter3x app'],
  ['PGPASSWORD=hunter2x psql -h db', 'PGPASSWORD=hunter3x psql -h db'],
  ['deploy --token=a1b2c3d4e5f6', 'deploy --token=a1b2c3d4e5f7'],
];

describe('the key of an action without a digest', () => {
  it.each(CORRECTED)('tells %s from its correction', (failed, corrected) => {
    expect(redact(failed).text).toBe(redact(corrected).text);
    expect(key(failed)).not.toBe(key(corrected));
    expect(key(failed)).toBe(key(failed));
  });

  it('is a hash that shows nothing of the text', () => {
    expect(key('mysql -phunter2x')).toMatch(/^[0-9a-f]{64}$/);
  });

  describe('in Guard', () => {
    let audrey;
    let controller;

    beforeEach(() => {
      rmSync(TEST_DIR, { recursive: true, force: true });
      mkdirSync(TEST_DIR, { recursive: true });
      audrey = new Audrey({
        dataDir: TEST_DIR,
        agent: 'action-key-test',
        embedding: { provider: 'mock', dimensions: 8 },
      });
      controller = new MemoryController(audrey);
    });

    afterEach(() => {
      audrey.close();
      rmSync(TEST_DIR, { recursive: true, force: true });
    });

    it.each([
      ...CORRECTED,
      [
        'docker run --network mongo -p 8081:8081 app',
        'docker run --network mongo -p 8082:8081 app',
      ],
    ])('blocks a repeat of %s and not its correction', async (failed, corrected) => {
      const action = command => ({ tool: 'Bash', command, action: command });
      await controller.afterAction({
        action: action(failed),
        outcome: 'failed',
        errorSummary: 'exit code 1',
      });

      expect((await controller.beforeAction(action(failed))).decision).toBe('block');
      expect((await controller.beforeAction(action(corrected))).decision).not.toBe('block');
    });
  });
});
