import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { Audrey } from '../dist/src/index.js';

const TEST_DIR = './test-forget-match-data';
const VAULT = 'The vault code is MARIGOLD-7 and Ada Sample keeps it';

describe('finding deleted text', () => {
  let audrey;

  const note = (content, extra = {}) =>
    audrey.encode({ content, source: 'told-by-user', ...extra });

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

  const recordOutput = (output, extra = {}) =>
    recordEvent(undefined, { event: 'PostToolUse', outcome: 'succeeded', output, ...extra });

  async function consolidate(contents, principle) {
    const ids = [];
    for (const content of contents) {
      ids.push(await audrey.encode({ content, source: 'direct-observation' }));
    }
    await audrey.waitForIdle();
    await audrey.consolidate({
      minClusterSize: contents.length,
      similarityThreshold: -1,
      extractPrinciple: () => ({ content: principle, type: 'semantic' }),
    });
    return { ids, derived: audrey.db.prepare('SELECT * FROM semantics ORDER BY id DESC').get() };
  }

  const isStored = id =>
    ['episodes', 'semantics'].some(table =>
      audrey.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id),
    );

  beforeEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
    audrey = new Audrey({
      dataDir: TEST_DIR,
      agent: 'claude-code',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(async () => {
    await audrey.closeAsync();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  describe('a purge takes out of an event', () => {
    it.each([
      [
        'a code',
        VAULT,
        'Error: code MARIGOLD-7 was rejected',
        'Error: code [REMOVED] was rejected',
      ],
      ['a code after a sign', VAULT, 'ran open --code=MARIGOLD-7', 'ran open --code=[REMOVED]'],
      [
        'a code in a name',
        'the word at the gate is hunter2',
        'no key vault_hunter2',
        'no key vault_[REMOVED]',
      ],
      [
        'a number',
        'The gate opens with 77120.',
        'Error: 77120 is wrong',
        'Error: [REMOVED] is wrong',
      ],
      [
        'an address',
        'Reach Ada at ada.sample@example.org after noon',
        '550 ada.sample@example.org: unknown',
        '550 [REMOVED]: unknown',
      ],
      [
        'a quotation that breaks off',
        VAULT,
        'The vault code is MARIGOLD-7 and Ada… (use --verbose)',
        '[REMOVED] and Ada... (use --verbose)',
      ],
      [
        'the end of a quotation',
        VAULT,
        '... code is MARIGOLD-7 and Ada Sample keeps it | next row',
        '... code is [REMOVED] | next row',
      ],
      [
        'an item of a list',
        '- Ada Sample has the spare key\n- the desk opens at nine',
        'mail: Ada Sample has the spare key, twice',
        'mail: [REMOVED], twice',
      ],
      [
        'a heading',
        '# Ada Sample has the spare key\nSee below.',
        'mail: Ada Sample has the spare key, twice',
        'mail: [REMOVED], twice',
      ],
      [
        'what a label names',
        'Remember: Ada Sample has the spare key',
        'mail: Ada Sample has the spare key, twice',
        'mail: [REMOVED], twice',
      ],
      [
        'one clause',
        'Ada Sample has the spare key, and the desk opens at nine',
        'mail: Ada Sample has the spare key (twice)',
        'mail: [REMOVED] (twice)',
      ],
      [
        'text that was in bold',
        '**Spare key**: with Ada Sample on Mondays',
        'mail: Spare key: with Ada Sample on Mondays, twice',
        'mail: [REMOVED], twice',
      ],
    ])('%s', async (_name, content, error, left) => {
      const id = await note(content);
      const event = recordEvent(error);

      audrey.forget(id, { purge: true });

      expect(event().error_summary).toBe(left);
    });

    const CAFE = 'Le café Zoé ouvre à neuf heures';
    it.each([
      ['a non-breaking space', VAULT, VAULT.replace(' code', '\u00a0code')],
      ['a non-breaking space in the memory', VAULT.replace(' code', '\u00a0code'), VAULT],
      ['separate accents', CAFE, CAFE.normalize('NFD')],
      ['escaped accents', CAFE, 'Le caf\\u00e9 Zo\\u00e9 ouvre \\u00e0 neuf heures'],
      ['curly quotes', "Ada's dog isn't in", 'Ada\u2019s dog isn\u2019t in'],
      ['another hyphen', 'the red-brick house', 'the red\u2011brick house'],
      ['a zero-width space', VAULT, VAULT.replace('code', 'code\u200b')],
      ['terminal colours', VAULT, VAULT.replace('code', '\u001b[31mcode\u001b[0m')],
      ['HTML entities', 'Tom & Ada say "wait here"', 'Tom &amp; Ada say &quot;wait here&#34;'],
      ['percent signs', VAULT, encodeURIComponent(VAULT)],
      ['a sharp s in capitals', 'Die Straße ist gesperrt', 'DIE STRASSE IST GESPERRT'],
      ['a dotted capital I', 'İzmir kasa kodu', 'İZMİR KASA KODU'],
    ])('the same text with %s', async (_name, content, written) => {
      const id = await note(content);
      const mixed = recordEvent(`gate: ${written} (end)`);
      const alone = recordEvent(written);

      audrey.forget(id, { purge: true });

      expect(mixed().error_summary).toBe('gate: [REMOVED] (end)');
      expect(alone().error_summary).toBeNull();
    });

    it.each([
      ['金庫の番号は二〇九六', '注意金庫の番号は二〇九六です', '注意[REMOVED]です'],
      ['暗証番号は2096', '現在の暗証番号は2096です', '現在の[REMOVED]です'],
      [
        '金庫の番号は2096です。鍵は田中さんが持っています。',
        '担当: 金庫の番号は2096です、と表示',
        '担当: [REMOVED]、と表示',
      ],
      ['鍵は田中さんが持っています。', '表示: 鍵は田中さんが持っています と', '表示: [REMOVED] と'],
    ])('text in a script without spaces: %s', async (content, error, left) => {
      const id = await note(content);
      const event = recordEvent(error);

      audrey.forget(id, { purge: true });

      expect(event().error_summary).toBe(left);
    });

    it.each(['#!$%&*+=?@^~|<>', '🔑🚪🔑🔑'])('a memory without letters: %s', async content => {
      const id = await note(content);
      const alone = recordEvent(content);
      const mixed = recordEvent(`entered ${content} at prompt`);

      audrey.forget(id, { purge: true });

      expect(alone().error_summary).toBeNull();
      expect(mixed().error_summary).toBe('entered [REMOVED] at prompt');
    });

    it.each(['---', '=>', '🔑'])('a sign only where it stands alone: %s', async content => {
      const id = await note(content);
      const alone = recordEvent(content);
      const mixed = recordEvent(`a ${content} b`);

      audrey.forget(id, { purge: true });

      expect(alone().error_summary).toBeNull();
      expect(mixed().error_summary).toBe(`a ${content} b`);
    });

    it('what is left of a memory after parts of it were purged as other memories', async () => {
      const event = recordEvent(
        'desk: Ada Sample keeps the spare key in the blue box by the door, ok',
      );
      for (const content of ['Ada Sample', 'the blue box']) {
        audrey.forget(await note(content), { purge: true });
      }
      expect(event().error_summary).toBe(
        'desk: [REMOVED] keeps the spare key in [REMOVED] by the door, ok',
      );

      const id = await note('Ada Sample keeps the spare key in the blue box by the door');
      audrey.forget(id, { purge: true });

      expect(event().error_summary).toBe('desk: [REMOVED], ok');
    });

    it('a failure whose message is quoted without its exit status', async () => {
      const message = 'Exit code 1\nvault: the code has expired since May\nAda Sample was told';
      const { event: source } = audrey.observeTool({
        event: 'PostToolUseFailure',
        tool: 'Bash',
        outcome: 'failed',
        errorSummary: message,
      });
      audrey.db
        .prepare("UPDATE memory_events SET receipt_id = 'receipt-1' WHERE id = ?")
        .run(source.id);
      const id = await note(
        `Tool failure: Bash failed while attempting: input_chars=9 command=./open.sh. Error: ${message.replaceAll('\n', ' ')}`,
        { context: { autopilotReceiptId: 'receipt-1' } },
      );
      const whole = recordEvent(`log: ${message.split('\n').slice(1).join(' ')} (2nd)`);
      const line = recordEvent('log: vault: the code has expired since May (3rd)');

      audrey.forget(id, { purge: true });

      expect(whole().error_summary).toBe('log: [REMOVED] (2nd)');
      expect(line().error_summary).toBe('log: [REMOVED] (3rd)');
    });

    it('keys, numbers and names, wherever they hold the memory', async () => {
      const ids = await Promise.all(
        [
          VAULT,
          '77120',
          'vault-7.ada.example',
          '/srv/ada-2096',
          'ada/pin-2096',
          'vault_marigold_7',
          'ada sample session',
        ].map(content => note(content)),
      );
      const kept = recordOutput({ [VAULT]: 'x', pin: 77120 }, { retainDetails: true });
      const metadata = recordEvent('one', {
        metadata: { [VAULT]: 1, host: 'vault-7.ada.example', relative_path: 'ada/pin-2096' },
      });
      const host = recordEvent('two', { metadata: { host: VAULT } });
      const place = recordEvent('three', { cwd: '/srv/ada-2096' });
      const names = recordEvent('four', {
        tool: 'vault_marigold_7',
        sessionId: 'ada sample session',
      });

      for (const id of ids) audrey.forget(id, { purge: true });

      expect(kept().metadata.redacted_output).toEqual({ '[REMOVED]': 'x', pin: '[REMOVED]' });
      expect(metadata().metadata).toEqual({
        '[REMOVED]': 1,
        host: '[REMOVED]',
        relative_path: '[REMOVED]',
      });
      expect(host().metadata.host).toBe('[REMOVED]');
      expect(place().cwd).toBe('[REMOVED]');
      expect(names()).toMatchObject({ tool_name: null, session_id: null });
    });

    it('without delay from a long row of one sign', async () => {
      const ids = [await note(`${'.'.repeat(40_000)}x`), await note(`${'\\'.repeat(40_000)}x`)];
      recordOutput('\\'.repeat(40_000), { retainDetails: true });

      const started = performance.now();
      for (const id of ids) audrey.forget(id, { purge: true });

      expect(performance.now() - started).toBeLessThan(2000);
    });

    it('nothing that only looks alike', async () => {
      const kept = [
        'row 20961 of 12096 took 0.2096 s',
        'released 1.2096.3 on 2096-12-22',
        'MARIGOLD-75 and MARIGOLD-7B are other codes',
        'python3: utf-8 needs sha256',
        'a --- b => c ... d',
        'commander, note two things: the vaulted hall is closed',
      ];
      const events = kept.map(text => [recordEvent(text), recordOutput(text)]);
      const before = events.map(pair => pair.map(read => read()));

      for (const content of [
        VAULT,
        'The badge is 2096, use python3 with utf-8 and sha256.',
        '---',
        '...',
        '=>',
        'Note: command, vault',
      ]) {
        audrey.forget(await note(content), { purge: true });
      }

      expect(events.map(pair => pair.map(read => read()))).toEqual(before);
    });

    it('no name that other code looks events up by', async () => {
      const marker = await note('marker');
      const event = recordEvent('disk full', {
        tool: 'Bash',
        cwd: '/srv/src/audrey',
        sessionId: 'night',
        metadata: {
          guard: true,
          guard_phase: 'before',
          autopilot_host: 'claude-code',
          evidence_ids: [marker],
          relative_path: 'src/audrey',
        },
      });
      const before = event();

      for (const word of ['Bash', 'src', 'audrey', 'guard', 'before', 'night', 'claude-code']) {
        audrey.forget(await note(word), { purge: true });
      }
      audrey.forget(await note(marker), { purge: true });

      expect(event()).toEqual(before);
    });
  });

  describe('a forget', () => {
    it.each([
      ['Retry when npm says: Process completed with exit code 1.', 'exit code 1'],
      [
        'Retry when npm says: Process completed with exit code 1.',
        'npm: Process completed with exit code 1',
      ],
      ['Grafana listens on 3000 here.', '3000'],
      ['Ports in use\n3000\n8080', 'proxy 8080 refused'],
      ['Goals\n2026\nShip it', 'log 2026 rotated'],
      ['Upgrade done. Node 24.1.0. Restart later.', 'engine wants Node 24.1.0 or newer'],
    ])('keeps the reason of an unrelated failure: %j, %j', async (content, error) => {
      const id = await note(content);
      const event = recordEvent(error);

      audrey.forget(id);

      expect(event().error_summary).toBe(error);
      expect(audrey.recentFailures()[0].last_error_summary).toBe(error);
    });

    it('takes a code or a sentence of the memory out of any error', async () => {
      const id = await note(`${VAULT}. Ask at the blue door.`);
      const code = recordEvent('Error: code MARIGOLD-7 was rejected');
      const sentence = recordEvent('sign: ask at the blue door (closed)');

      audrey.forget(id);

      expect(code().error_summary).toBe('Error: code [REMOVED] was rejected');
      expect(sentence().error_summary).toBe('sign: [REMOVED] (closed)');
    });
  });

  describe('in the sources of a consolidated memory', () => {
    it.each([
      [
        'a year',
        ['Budget for 2026 was approved', 'The 2026 picnic is on June 9', 'badge office'],
        'Archive reports from 2026.',
        2,
      ],
      [
        'a format',
        ['The importer reads UTF-8', 'Ada prefers UTF-8 in mails', 'badge office'],
        'Save files as UTF-8.',
        0,
      ],
      [
        'a port',
        ['Port 8080 serves the demo', 'Grafana moved to 8080', 'badge office'],
        'Do not bind 8080.',
        2,
      ],
      [
        'a turn of phrase',
        ['The user prefers window seats', 'The user prefers calls before noon', 'badge office'],
        'The user prefers tabs.',
        2,
      ],
    ])('does not delete one that shares only %s', async (_name, contents, principle, similar) => {
      const { ids, derived } = await consolidate(contents, principle);
      audrey.db
        .prepare(
          `INSERT INTO semantics (id, content, agent, state, evidence_episode_ids, created_at)
           VALUES ('other', 'Ada leads the finance team', 'claude-code', 'active', ?, '2026-01-01')`,
        )
        .run(JSON.stringify([ids[1]]));

      const result = audrey.forget(derived.id, { purge: true });

      expect(result.keptSources).toEqual(ids);
      expect(result.mayAlsoHold ?? []).toEqual(ids.slice(0, similar));
      expect(result).not.toHaveProperty('cascadedEpisodes');
      expect([...ids, 'other'].every(isStored)).toBe(true);
    });

    it('deletes one that holds the memory, or that the memory holds, and names the rest', async () => {
      const { ids, derived } = await consolidate(
        [
          'Use tabs in Go files. Ada said so in May.',
          'tabs in Go',
          'The code MARIGOLD-7 is for tabs',
          'badge office',
        ],
        'Use tabs in Go files. The code is MARIGOLD-7.',
      );

      const result = audrey.forget(derived.id, { purge: true });

      expect(ids.map(isStored)).toEqual([false, false, true, true]);
      expect(result).toMatchObject({
        cascadedEpisodes: 2,
        keptSources: ids.slice(2),
        mayAlsoHold: [ids[2]],
      });
    });
  });

  describe('in other memories', () => {
    it.each([
      ['its context', { context: { detail: `seen: ${VAULT}` } }],
      ['a tag', { tags: [VAULT] }],
      ['its mood', { affect: { valence: 0, arousal: 0, label: VAULT } }],
    ])('names one that has the text in %s', async (_name, extra) => {
      const id = await note(VAULT);
      const other = await note('Door note', extra);

      expect(audrey.forget(id, { purge: true }).alsoHeldBy).toEqual([other]);
    });

    it('names those that may hold some of it, apart from those that hold it', async () => {
      const id = await note(`${VAULT}, since May 2026`);
      const code = await note('Open the vault with MARIGOLD-7');
      const clause = await note('They say the vault code is MARIGOLD-7 and Ada Sample keeps it');
      await note('Budget for 2026');

      const result = audrey.forget(id, { purge: true });

      expect(result).not.toHaveProperty('alsoHeldBy');
      expect(result.mayAlsoHold).toEqual([code, clause]);
    });

    it.each([
      ['PIN 209', 'PIN 209'],
      ['The vault code is MARIGOLD-7, and Ada Sample keeps it!', VAULT],
    ])('purges a hidden copy with the live one: %s', async (hidden, live) => {
      const old = await note(hidden);
      audrey.forget(old);

      const result = audrey.forget(await note(live), { purge: true });

      expect(result.cascadedEpisodes).toBe(1);
      expect(isStored(old)).toBe(false);
    });

    it('names a hidden memory that has only the code', async () => {
      const old = await note('Open the vault with MARIGOLD-7');
      audrey.forget(old);

      const result = audrey.forget(await note(VAULT), { purge: true });

      expect(result.mayAlsoHold).toEqual([old]);
      expect(isStored(old)).toBe(true);
    });
  });
});
