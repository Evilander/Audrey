import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Audrey } from '../dist/src/index.js';
import { confidentProcedure, wordPipeline } from './setup/word-embeddings.js';

let audrey;
let directory;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'audrey-capsule-ranking-'));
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

const entriesOf = capsule => Object.values(capsule.sections).flat();

describe('capsule order and budget', () => {
  it('spends the budget on the relevant note before a more trusted procedure', async () => {
    const answer = await note('Invoices are archived in the cold storage bucket', {
      source: 'inference',
      salience: 0.2,
    });
    confidentProcedure(
      audrey,
      'procedure-loud',
      'Invoices need a purchase order number before approval',
    );

    const capsule = await audrey.capsule('where are invoices archived, which storage bucket', {
      budgetChars: 70,
      recentChangeWindowHours: 0,
    });

    expect(entriesOf(capsule).map(entry => entry.memory_id)).toEqual([answer]);
    expect(capsule.truncated).toBe(true);
  });

  it('orders the entries of a section by relevance', async () => {
    await note('The printer needs toner', { salience: 1 });
    const close = await note('The printer on floor two jams on glossy paper', {
      source: 'inference',
      salience: 0.4,
    });
    const capsule = await audrey.capsule('printer jams on glossy paper', {
      recentChangeWindowHours: 0,
    });
    const facts = [
      ...capsule.sections.project_facts,
      ...capsule.sections.uncertain_or_disputed,
    ].filter(entry => entry.memory_id === close || entry.content.includes('toner'));
    expect(facts.find(entry => entry.memory_id === close).relevance).toBeGreaterThan(
      facts.find(entry => entry.content.includes('toner')).relevance,
    );

    confidentProcedure(audrey, 'procedure-far', 'Order printer supplies on Mondays');
    confidentProcedure(
      audrey,
      'procedure-near',
      'Clear printer jams by removing the glossy paper tray',
    );
    audrey.db
      .prepare(
        "UPDATE procedures SET salience = 0.3, retrieval_count = 0 WHERE id = 'procedure-near'",
      )
      .run();
    const { procedures } = (await audrey.capsule('printer jams on glossy paper')).sections;
    expect(procedures.map(entry => entry.memory_id)).toEqual(['procedure-near', 'procedure-far']);
    expect(procedures[0].confidence).toBeLessThan(procedures[1].confidence);
  });

  it('gives must-follow rules the budget first and lets a caller name others', async () => {
    const rule = await note('Never publish from a laptop', {
      tags: ['must-follow'],
      context: { audrey_trust: 'user-verified' },
    });
    const fact = await note('The release notes template lives in the docs folder');
    audrey.observeTool({
      event: 'PostToolUseFailure',
      tool: 'Bash',
      outcome: 'failed',
      errorSummary: 'registry refused the token',
      cwd: directory,
    });
    const build = options =>
      audrey.capsule('where does the release notes template live', {
        recentChangeWindowHours: 0,
        ...options,
      });

    const roomy = await build({});
    const sizeOf = id => {
      const entry = entriesOf(roomy).find(e => e.memory_id === id);
      return entry.content.length + (entry.recommended_action?.length ?? 0);
    };
    const budgetChars = sizeOf(rule) + sizeOf(fact);
    const [failure] = roomy.sections.risks;
    expect(failure.relevance).toBe(0);

    const tight = await build({ budgetChars });
    expect(entriesOf(tight).map(entry => entry.memory_id)).toEqual([rule, fact]);

    const guarded = await build({
      budgetChars: sizeOf(rule) + sizeOf(failure.memory_id),
      prioritySections: ['must_follow', 'risks'],
    });
    expect(guarded.sections.risks).toHaveLength(1);
    expect(guarded.sections.project_facts).toEqual([]);
  });

  it('keeps the failures Guard decides on ahead of relevant notes', async () => {
    for (const day of ['Monday', 'Tuesday', 'Wednesday']) {
      await note(`Deploy the payments service to staging every ${day} after the morning sync`);
    }
    audrey.observeTool({
      event: 'PostToolUseFailure',
      tool: 'Bash',
      outcome: 'failed',
      errorSummary: 'registry refused the token',
    });
    const preflight = await audrey.preflight('deploy the payments service to staging', {
      tool: 'Bash',
      budgetChars: 250,
    });
    expect(preflight.capsule.truncated).toBe(true);
    expect(preflight.recent_failures).toHaveLength(1);
  });

  it('charges a long entry only for what the caller will show', async () => {
    const long = `Harbour crane maintenance log. ${'Bearings were greased and inspected. '.repeat(60)}`;
    const id = await note(long);
    const query = 'harbour crane maintenance bearings';
    const options = { budgetChars: 1000, recentChangeWindowHours: 0 };

    const full = await audrey.capsule(query, options);
    expect(entriesOf(full)).toEqual([]);
    expect(full.truncated).toBe(true);

    const shown = await audrey.capsule(query, { ...options, maxEntryChars: 800 });
    const [entry] = entriesOf(shown);
    expect(entry.memory_id).toBe(id);
    expect(entry.content).toHaveLength(long.length);
    expect(shown.used_chars).toBe(800);
    expect(shown.truncated).toBe(false);
  });

  it('gives a contradiction the relevance of the claim the query is about', async () => {
    const near = await note('The cache expires after ten minutes');
    const far = await note('Penguins huddle for warmth');
    audrey.db
      .prepare(
        `INSERT INTO contradictions (id, claim_a_id, claim_a_type, claim_b_id, claim_b_type, state,
           created_at) VALUES ('conflict', ?, 'episodic', ?, 'episodic', 'open', ?)`,
      )
      .run(far, near, new Date().toISOString());
    const capsule = await audrey.capsule('when does the cache expire, ten minutes');
    const claim = entriesOf(capsule).find(entry => entry.memory_id === near);
    expect(claim.relevance).toBeGreaterThan(0);
    expect(capsule.sections.contradictions[0].relevance).toBe(claim.relevance);
  });

  it('reports no relevance when the query is blank', async () => {
    await note('A quiet note');
    const entries = entriesOf(await audrey.capsule('  '));
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every(entry => entry.relevance === 0)).toBe(true);
  });
});
