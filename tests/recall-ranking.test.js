import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Audrey } from '../dist/src/index.js';
import {
  keywordTerms,
  matchAnyTerm,
  planKeywordSearch,
  searchFTSEpisodes,
} from '../dist/src/fts.js';
import { keywordHitsByType } from '../dist/src/hybrid-recall.js';
import { confidentProcedure, wordPipeline } from './setup/word-embeddings.js';

let audrey;
let directory;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'audrey-ranking-'));
  audrey = new Audrey({
    dataDir: directory,
    agent: 'ranking-test',
    embedding: { provider: 'local', pipelineFactory: wordPipeline },
  });
});

afterEach(async () => {
  await audrey.closeAsync();
  rmSync(directory, { recursive: true, force: true });
});

const note = (content, options = {}) =>
  audrey.encode({ content, source: 'direct-observation', ...options });

describe('keyword search', () => {
  beforeEach(async () => {
    await note('The payout worker retries on HTTP 429 with exponential backoff');
    await note('Staging deploys run from the release branch every Tuesday');
    await note('The kitchen renovation starts in March');
  });

  const keyword = async (query, options = {}) =>
    (await audrey.recall(query, { retrieval: 'keyword', ...options })).map(r => r.content);

  it('finds a memory from a sentence it only partly shares words with', async () => {
    const [first] = await keyword('why does the payout worker keep failing with a 429 at night?');
    expect(first).toContain('HTTP 429');
  });

  it('still finds it when the query carries terms no memory has', async () => {
    const query = `payout worker 429\n prompt_sha256=${'ab12'.repeat(16)} prompt_chars=17`;
    const [first] = await keyword(query);
    expect(first).toContain('HTTP 429');
  });

  it('ranks by how much of the query a memory holds', async () => {
    await note('The payout report is mailed on Fridays');
    const results = await keyword('payout worker retries');
    expect(results).toHaveLength(2);
    expect(results[0]).toContain('payout worker retries');
  });

  it.each([
    'deploys" OR "kitchen',
    'NOT deploys',
    'NEAR(staging deploys, 2)',
    'content: deploys',
    'tags:deploys -branch',
    '{content tags} : deploys*',
    '^deploys + (release',
    'deploys"; DROP TABLE fts_episodes; --',
    'deploys \u0000 *** "" __ ()',
  ])('treats query syntax as plain words: %s', async query => {
    const results = await audrey.recall(query, { retrieval: 'keyword' });
    expect(results.partialFailure).toBeUndefined();
    expect(results.map(r => r.content)).toContain(
      'Staging deploys run from the release branch every Tuesday',
    );
  });

  it('gives a query of function words no keyword evidence', async () => {
    expect(keywordTerms('What is it that you have now?')).toEqual([]);
    expect(await keyword('What is it that you have now?')).toEqual([]);
    const results = await audrey.recall('What is it that you have now?', { retrieval: 'hybrid' });
    expect(results.length).toBeGreaterThan(0);
  });

  it('searches each word once and bounds how many it searches', () => {
    expect(keywordTerms('Deploy, deploy; DEPLOY the_release!')).toEqual(['deploy', 'the_release']);
    const long = Array.from({ length: 5000 }, (_, i) => `word${i}`).join(' ');
    expect(keywordTerms(long)).toHaveLength(64);
    expect(() => keywordHitsByType(audrey.db, long, ['episodic'], 10)).not.toThrow();
  });

  it('measures a hit as a share of the query', async () => {
    const share = (query, content) => {
      const id = audrey.db.prepare('SELECT id FROM episodes WHERE content = ?').get(content).id;
      const hits = keywordHitsByType(audrey.db, query, ['episodic'], 10).get('episodic');
      return hits.find(hit => hit.id === id)?.share ?? 0;
    };
    const payout = 'The payout worker retries on HTTP 429 with exponential backoff';
    const all = share('payout worker retries backoff', payout);
    const half = share('payout worker orchid lantern', payout);
    const one = share('payout', payout);
    expect(all).toBeGreaterThan(0.8);
    expect(all).toBeLessThanOrEqual(1);
    expect(half).toBeCloseTo(all / 2, 1);
    // One word is weak evidence even when it is the whole query.
    expect(one).toBeLessThan(half);
    expect(one).toBeGreaterThan(0);
  });

  it('keeps the share meaningful in a store with a single memory', async () => {
    audrey.db.exec('DELETE FROM fts_episodes');
    audrey.db
      .prepare('INSERT INTO fts_episodes (id, content, tags) VALUES (?, ?, ?)')
      .run('only', 'Releases are cut from the main branch after the smoke test', '');
    const terms = keywordTerms('how do releases get cut from the main branch?');
    const { match, fullRank } = planKeywordSearch(audrey.db, 'fts_episodes', terms);
    const { rank } = audrey.db
      .prepare('SELECT bm25(fts_episodes) AS rank FROM fts_episodes WHERE fts_episodes MATCH ?')
      .get(match);
    // Four of the five words: releases, cut, main and branch, but not get.
    expect(-rank / fullRank).toBeCloseTo(0.8, 1);
  });

  it('spends nothing on words that most of a large store shares', () => {
    const { db } = audrey;
    const insert = db.prepare('INSERT INTO fts_episodes (id, content, tags) VALUES (?, ?, ?)');
    const row = db.prepare(
      `INSERT INTO episodes (id, content, source, agent, source_reliability, created_at)
       VALUES (?, ?, 'tool-result', 'ranking-test', 0.8, '2026-01-01T00:00:00.000Z')`,
    );
    db.transaction(() => {
      for (let i = 0; i < 1200; i++) {
        const content = `npm run deploy step ${i}${i % 100 === 0 ? ' canary' : ''}${i === 700 ? ' rollback' : ''}`;
        row.run(`bulk-${i}`, content);
        insert.run(`bulk-${i}`, content, '');
      }
    })();
    const plan = words => planKeywordSearch(db, 'fts_episodes', words);

    const words = ['npm', 'run', 'deploy', 'canary', 'rollback', 'orchid'];
    expect(plan(words).match).toBe(matchAnyTerm(['canary', 'rollback']));
    const top = searchFTSEpisodes(db, plan(words).match, 12);
    expect(top.map(hit => hit.id)).toEqual(
      searchFTSEpisodes(db, matchAnyTerm(words), 12).map(hit => hit.id),
    );
    expect(top[0].id).toBe('bulk-700');

    // With no better word to go by, the common ones still find something.
    expect(plan(['npm', 'deploy', 'orchid']).match).toBe(matchAnyTerm(['npm', 'deploy']));
    expect(plan(['orchid', 'lantern'])).toBeUndefined();
  });

  it('keeps shared words in a small store, where they are still a lead', () => {
    const plan = planKeywordSearch(audrey.db, 'fts_episodes', ['the', 'payout']);
    expect(plan.match).toBe(matchAnyTerm(['the', 'payout']));
  });
});

describe('recall order', () => {
  it.each(['vector', 'hybrid'])(
    'puts the memory that answers a %s query above more trusted ones',
    async retrieval => {
      const answer = await note('Invoices are archived in the cold storage bucket', {
        source: 'inference',
        salience: 0,
      });
      await note('Invoices have a due date', { salience: 1 });
      confidentProcedure(
        audrey,
        'procedure-loud',
        'Invoices need a purchase order number before approval',
      );

      const results = await audrey.recall('where are invoices archived, cold storage or bucket', {
        retrieval,
      });

      expect(results[0].id).toBe(answer);
      const trusted = results.find(r => r.id === 'procedure-loud');
      expect(trusted.confidence).toBeGreaterThan(results[0].confidence + 0.3);
      expect(trusted.relevance).toBeLessThan(results[0].relevance);
    },
  );

  it('does not let confidence change a score', async () => {
    const id = await note('Backups run nightly at two', { salience: 0 });
    const scoreAt = async salience => {
      audrey.db.prepare('UPDATE episodes SET salience = ? WHERE id = ?').run(salience, id);
      const [result] = await audrey.recall('when do backups run nightly');
      return result;
    };
    const low = await scoreAt(0);
    const high = await scoreAt(1);
    expect(high.confidence).toBeGreaterThan(low.confidence);
    expect(high.relevance).toBe(low.relevance);
    expect(high.score).toBe(low.score);
  });

  it('uses confidence to order results the query cannot separate', async () => {
    const weak = await note('alpha queue drained', { salience: 0.1 });
    const strong = await note('drained queue beta', { salience: 0.9 });
    const results = await audrey.recall('drained queue', { retrieval: 'vector' });
    expect(results[0].relevance).toBeCloseTo(results[1].relevance, 10);
    expect(results.map(r => r.id)).toEqual([strong, weak]);
  });

  it('gives a memory only keywords found its real similarity as well', async () => {
    // Vector search returns the nearest three rows for a limit of one.
    for (let i = 0; i < 4; i++) await note(`gateway timeout gateway timeout case ${i}`);
    const rare = await note(
      'zx90210 is the error the gateway logs after the regional failover of the primary cluster',
    );
    const query = 'gateway timeout zx90210 failover cluster regional';
    const [vectorOnly] = await audrey.recall(query, { retrieval: 'vector', limit: 1 });
    expect(vectorOnly.id).not.toBe(rare);

    const [first] = await audrey.recall(query, { retrieval: 'hybrid', limit: 1 });
    const [{ share }] = keywordHitsByType(audrey.db, query, ['episodic'], 1).get('episodic');
    expect(first.id).toBe(rare);
    expect(first.relevance).toBeGreaterThan(share);
  });

  it('keeps keyword results when a vector table is missing', async () => {
    const id = await note('The orchid greenhouse sensor reports in Kelvin');
    audrey.db.exec('DROP TABLE vec_episodes');
    const results = await audrey.recall('orchid greenhouse sensor');
    expect(results.partialFailure).toBe(true);
    expect(results.map(r => r.id)).toEqual([id]);
    expect(results[0].relevance).toBeGreaterThan(0.5);
  });

  it('raises a note recorded in the current project but not an automatic failure record', async () => {
    const context = { cwd: '/work/app', projectNamespace: 'app' };
    const saved = await note('Lint passes only with the strict flag', { context });
    const failure = await note('Tool failure: Bash failed while running lint strict', {
      source: 'tool-result',
      tags: ['tool-failure', 'failure-prevention'],
      context,
    });
    const results = await audrey.recall('lint strict flag', { context });
    const find = id => results.find(r => r.id === id);
    expect(find(saved).contextMatch).toBe(1);
    expect(find(saved).score).toBeGreaterThan(find(saved).relevance);
    expect(find(failure).contextMatch).toBeUndefined();
    expect(find(failure).score).toBe(find(failure).relevance);
  });
});

describe('duplicates', () => {
  it('does not mistake a long log for a copy of a short note', async () => {
    const short = await note('The backup valve must stay closed while the pump primes', {
      source: 'inference',
    });
    const log = Array.from({ length: 40 }, (_, i) => `[${i}] pump valve closed`).join('\n');
    const long = await note(log, { source: 'tool-result', salience: 1 });
    const results = await audrey.recall('is the pump valve closed');
    expect(results.map(r => r.id).sort()).toEqual([short, long].sort());
  });

  it('shows the better-sourced copy even when the other matches the query more closely', async () => {
    const guess = await note('The outage was caused by the expired database certificate', {
      source: 'model-generated',
    });
    const observed = await note(
      'The outage was caused by the expired database certificate on host seven',
    );
    const results = await audrey.recall('outage caused by expired database certificate', {
      retrieval: 'vector',
    });
    expect(results.map(r => r.id)).toEqual([observed]);
    expect(results.map(r => r.id)).not.toContain(guess);
  });
});

describe('relevance', () => {
  it('is on the same 0 to 1 scale in every retrieval mode', async () => {
    await note('Audrey releases are published by the tag workflow');
    await note('The dog is called Biscuit');
    confidentProcedure(audrey, 'procedure-tea', 'Warm the pot before brewing tea');
    for (const retrieval of ['vector', 'keyword', 'hybrid']) {
      const results = await audrey.recall('how are audrey releases published', { retrieval });
      expect(results[0].content).toContain('releases');
      expect(results[0].relevance).toBeGreaterThan(0.5);
      for (const { relevance } of results) {
        expect(relevance).toBeGreaterThanOrEqual(0);
        expect(relevance).toBeLessThanOrEqual(1);
      }
      for (const { relevance } of results.slice(1)) expect(relevance).toBeLessThan(0.3);
    }
  });

  it('counts agreement between meaning and words for more than either', async () => {
    await note('Audrey releases are published by the tag workflow');
    const relevance = async retrieval =>
      (await audrey.recall('audrey releases workflow schedule', { retrieval }))[0].relevance;
    const [vector, keyword, hybrid] = [
      await relevance('vector'),
      await relevance('keyword'),
      await relevance('hybrid'),
    ];
    expect(hybrid).toBeCloseTo(vector + keyword - vector * keyword, 6);
    expect(hybrid).toBeGreaterThan(Math.max(vector, keyword));
  });

  it.each(['', '   \n'])('is 0 for everything when the query is blank (%j)', async query => {
    const quiet = await note('A quiet note', { salience: 0.1 });
    const loud = await note('Another entry entirely', { salience: 0.9 });
    const results = await audrey.recall(query);
    expect(results.map(r => r.relevance)).toEqual([0, 0]);
    expect(results.map(r => r.id)).toEqual([loud, quiet]);
  });
});
