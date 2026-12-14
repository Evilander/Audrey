import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Audrey } from '../dist/src/audrey.js';
import * as AudreySDK from '../dist/src/index.js';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DIR = './test-audrey-main';

async function seedConsolidationCluster(brain, content) {
  await brain.encode({ content, source: 'direct-observation' });
  await brain.encode({ content, source: 'tool-result' });
  await brain.encode({ content, source: 'told-by-user' });
}

function normalizeSnapshot(snapshot) {
  const clone = JSON.parse(JSON.stringify(snapshot));
  delete clone.exportedAt;

  for (const key of [
    'episodes',
    'semantics',
    'procedures',
    'causalLinks',
    'contradictions',
    'consolidationRuns',
    'consolidationMetrics',
    'memoryEvents',
  ]) {
    if (Array.isArray(clone[key])) {
      clone[key].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    }
  }

  if (clone.config) {
    clone.config = Object.fromEntries(
      Object.entries(clone.config).sort(([a], [b]) => a.localeCompare(b)),
    );
  }

  return clone;
}

describe('Audrey', () => {
  let brain;

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: TEST_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('creates an Audrey instance', () => {
    expect(brain).toBeInstanceOf(Audrey);
  });

  it('encodes an episodic memory', async () => {
    const id = await brain.encode({
      content: 'Stripe API returned 429',
      source: 'direct-observation',
    });
    expect(typeof id).toBe('string');
  });

  it('recalls memories', async () => {
    await brain.encode({ content: 'Test observation', source: 'direct-observation' });
    const results = await brain.recall('test', {});
    expect(Array.isArray(results)).toBe(true);
  });

  it('returns encode diagnostics on the profiled path without changing encode()', async () => {
    const plainId = await brain.encode({
      content: 'plain encode diagnostics control',
      source: 'direct-observation',
    });
    const profiled = await brain.encodeWithDiagnostics({
      content: 'profiled encode diagnostics test',
      source: 'direct-observation',
    });

    expect(typeof plainId).toBe('string');
    expect(typeof profiled.id).toBe('string');
    expect(profiled.diagnostics.operation).toBe('memory_encode');
    expect(profiled.diagnostics.total_ms).toBeGreaterThanOrEqual(0);
    expect(profiled.diagnostics.spans.map(span => span.name)).toEqual(
      expect.arrayContaining([
        'encode.ensure_migrated',
        'encode.episode',
        'encode.embedding',
        'encode.write_episode',
        'encode.enqueue_background',
      ]),
    );
  });

  it('returns recall diagnostics on the profiled path without changing recall()', async () => {
    await brain.encode({
      content: 'profiled recall diagnostics test',
      source: 'direct-observation',
    });

    const plainResults = await brain.recall('profiled recall diagnostics', { limit: 5 });
    const profiled = await brain.recallWithDiagnostics('profiled recall diagnostics', { limit: 5 });

    expect(Array.isArray(plainResults)).toBe(true);
    expect(Array.isArray(profiled.results)).toBe(true);
    expect(profiled.diagnostics.operation).toBe('memory_recall');
    expect(profiled.diagnostics.total_ms).toBeGreaterThanOrEqual(0);
    expect(profiled.diagnostics.spans.map(span => span.name)).toEqual(
      expect.arrayContaining([
        'recall.ensure_migrated',
        'recall.embedding',
        'recall.episodic_knn',
        'recall.fts_lookup',
        'recall.fuse_results',
        'recall.result_guards',
      ]),
    );
  });

  it('reuses the main encode vector for post-encode checks', async () => {
    const embedSpy = vi.spyOn(brain.embeddingProvider, 'embed');

    await brain.encode({
      content: 'post-encode vector reuse test',
      source: 'direct-observation',
      affect: { valence: 0.2, arousal: 0.4 },
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(embedSpy).toHaveBeenCalledTimes(1);
  });

  it('tracks queued post-encode work and waitForIdle drains it', async () => {
    let releasePostEncode;
    const postEncodeDone = new Promise(resolve => {
      releasePostEncode = resolve;
    });
    brain._runPostEncode = vi.fn(async () => {
      await postEncodeDone;
    });

    const id = await brain.encode({
      content: 'queued post encode status test',
      source: 'direct-observation',
    });

    expect(typeof id).toBe('string');
    expect(brain.memoryStatus().pending_consolidation_count).toBe(1);

    releasePostEncode();
    await brain.waitForIdle();

    expect(brain.memoryStatus().pending_consolidation_count).toBe(0);
  });

  it('closeAsync drains the post-encode queue before closing the database', async () => {
    let releasePostEncode;
    const postEncodeDone = new Promise(resolve => {
      releasePostEncode = resolve;
    });
    let postEncodeCompleted = false;
    const originalRunPostEncode = brain._runPostEncode.bind(brain);
    brain._runPostEncode = vi.fn(async (...args) => {
      await postEncodeDone;
      postEncodeCompleted = true;
      return originalRunPostEncode(...args);
    });

    await brain.encode({ content: 'pre-close encode', source: 'direct-observation' });
    expect(brain.memoryStatus().pending_consolidation_count).toBe(1);

    // Race: caller invokes closeAsync while a post-encode task is in flight.
    // closeAsync must wait for the queue to drain before closing the DB.
    const closePromise = brain.closeAsync();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(postEncodeCompleted).toBe(false); // still draining

    releasePostEncode();
    const result = await closePromise;
    expect(postEncodeCompleted).toBe(true);
    expect(result?.drained).toBe(true);
  });

  it('close() warns when called with pending post-encode work', async () => {
    let releasePostEncode;
    brain._runPostEncode = vi.fn(async () => {
      await new Promise(resolve => {
        releasePostEncode = resolve;
      });
    });
    await brain.encode({ content: 'sync close warn', source: 'direct-observation' });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      brain.close();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('called with 1 pending post-encode tasks'),
      );
    } finally {
      errorSpy.mockRestore();
      releasePostEncode?.();
    }
  });

  it('waitForConsolidation waits for that row downstream work', async () => {
    let releasePostEncode;
    const postEncodeDone = new Promise(resolve => {
      releasePostEncode = resolve;
    });
    let settled = false;
    brain._runPostEncode = vi.fn(async () => {
      await postEncodeDone;
    });

    const encodePromise = brain
      .encode({
        content: 'wait for consolidation test',
        source: 'direct-observation',
        waitForConsolidation: true,
      })
      .then(id => {
        settled = true;
        return id;
      });

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    expect(brain.memoryStatus().pending_consolidation_count).toBe(1);

    releasePostEncode();
    const id = await encodePromise;

    expect(typeof id).toBe('string');
    expect(brain.memoryStatus().pending_consolidation_count).toBe(0);
  });

  it('tracks embedding warmup status', async () => {
    expect(brain.memoryStatus().embedding_warm).toBe(false);
    expect(brain.memoryStatus().warmup_duration_ms).toBeNull();

    await brain.startEmbeddingWarmup();

    const status = brain.memoryStatus();
    expect(status.embedding_warm).toBe(true);
    expect(status.warmup_duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('foreground encode waits for an in-flight embedding warmup', async () => {
    const originalEmbed = brain.embeddingProvider.embed.bind(brain.embeddingProvider);
    let releaseWarmup;
    const warmupGate = new Promise(resolve => {
      releaseWarmup = resolve;
    });
    vi.spyOn(brain.embeddingProvider, 'embed').mockImplementation(async text => {
      if (text === 'warmup') {
        await warmupGate;
      }
      return originalEmbed(text);
    });

    const warmup = brain.startEmbeddingWarmup();
    let settled = false;
    const encodePromise = brain
      .encode({
        content: 'encode waits for warmup',
        source: 'direct-observation',
      })
      .then(id => {
        settled = true;
        return id;
      });

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    releaseWarmup();
    await warmup;
    const id = await encodePromise;

    expect(typeof id).toBe('string');
    expect(settled).toBe(true);
    expect(brain.memoryStatus().embedding_warm).toBe(true);
  });

  it('does not leave partial state when embedding fails during encode', async () => {
    brain.embeddingProvider = {
      ...brain.embeddingProvider,
      embed: vi.fn().mockRejectedValue(new Error('embedding failed')),
    };

    await expect(
      brain.encode({ content: 'broken encode', source: 'direct-observation' }),
    ).rejects.toThrow('embedding failed');

    expect(brain.db.prepare('SELECT COUNT(*) AS c FROM episodes').get().c).toBe(0);
    expect(brain.db.prepare('SELECT COUNT(*) AS c FROM vec_episodes').get().c).toBe(0);
  });

  it('detects missing live vectors even when a stale vector keeps counts equal', async () => {
    const [live, stale] = await brain.encodeBatch([
      { content: 'live', source: 'inference' },
      { content: 'stale', source: 'inference' },
    ]);
    await brain.waitForIdle();
    brain.db.prepare("UPDATE episodes SET superseded_by = 'forgotten' WHERE id = ?").run(stale);
    brain.db.prepare('DELETE FROM vec_episodes WHERE id = ?').run(live);
    expect(brain.memoryStatus()).toMatchObject({
      episodes: 1,
      vec_episodes: 1,
      healthy: false,
      reembed_recommended: true,
    });
  });

  it('recall degrades gracefully when some vec tables are empty or unavailable', async () => {
    await brain.encode({ content: 'resilient recall test', source: 'direct-observation' });

    brain.db.exec('DELETE FROM vec_semantics');
    brain.db.exec('DROP TABLE vec_procedures');
    expect(brain.memoryStatus().healthy).toBe(false);

    const results = await brain.recall('resilient recall test');
    expect(results.some(r => r.content === 'resilient recall test')).toBe(true);
  });

  it('emits encode event', async () => {
    let emitted = false;
    brain.on('encode', () => {
      emitted = true;
    });
    await brain.encode({ content: 'Test', source: 'direct-observation' });
    expect(emitted).toBe(true);
  });

  it.each(['encode', 'encodeBatch'])(
    'waitForIdle and closeAsync include %s waiting for its provider',
    async method => {
      const gate = Promise.withResolvers();
      const started = Promise.withResolvers();
      const embed = brain.embeddingProvider.embed.bind(brain.embeddingProvider);
      brain.embeddingProvider.embed = async text => {
        started.resolve();
        await gate.promise;
        return embed(text);
      };
      const params = { content: 'write during shutdown', source: 'tool-result' };
      const write = method === 'encode' ? brain.encode(params) : brain.encodeBatch([params]);
      await started.promise;
      const idle = vi.fn();
      const wait = brain.waitForIdle().then(idle);
      const completed = vi.fn();
      brain.on('post-encode-complete', completed);
      const close = brain.closeAsync();
      await new Promise(resolve => setImmediate(resolve));
      expect(idle).not.toHaveBeenCalled();
      expect(brain.db.open).toBe(true);
      await expect(brain.encode(params)).rejects.toThrow(/closing|closed/i);
      gate.resolve();
      await Promise.all([write, wait, close]);
      expect(completed).toHaveBeenCalledTimes(1);
      expect(brain.db.open).toBe(false);
    },
  );

  it('reports writes still awaiting an embedding when the close deadline expires', async () => {
    const gate = Promise.withResolvers();
    vi.spyOn(brain.embeddingProvider, 'embed').mockReturnValue(gate.promise);
    const write = brain.encode({ content: 'delayed', source: 'inference' });
    await new Promise(resolve => setImmediate(resolve));
    await expect(brain.closeAsync(5)).resolves.toMatchObject({
      drained: false,
      pendingIds: [],
      pendingWrites: 1,
    });
    expect(brain.db.open).toBe(false);
    gate.reject(new Error('provider timeout'));
    await expect(write).rejects.toThrow('provider timeout');
  });

  it('can retry a failed embedding warmup', async () => {
    brain.on('error', () => {});
    const embed = vi
      .spyOn(brain.embeddingProvider, 'embed')
      .mockRejectedValueOnce(new Error('offline'));
    await expect(brain.startEmbeddingWarmup()).rejects.toThrow('offline');
    await brain.startEmbeddingWarmup();
    expect(embed).toHaveBeenCalledTimes(2);
    expect(brain.memoryStatus().embedding_warm).toBe(true);
  });

  it('reports failed or invalid reflection responses even without an error listener', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      brain.llmProvider = {
        complete: vi
          .fn()
          .mockRejectedValueOnce(new Error('offline'))
          .mockResolvedValueOnce({ content: 'null' }),
      };
      await expect(brain.reflect([])).resolves.toMatchObject({ encoded: 0, skipped: 'llm error' });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('offline'));
      await expect(brain.reflect([])).resolves.toMatchObject({
        encoded: 0,
        skipped: 'invalid llm response',
      });
    } finally {
      log.mockRestore();
    }
  });

  it('runs consolidation', async () => {
    const result = await brain.consolidate();
    expect(result).toHaveProperty('runId');
    expect(result).toHaveProperty('status');
  });

  it('honors the configured consolidation threshold and per-call overrides', async () => {
    brain.close();
    brain = new Audrey({ dataDir: TEST_DIR, consolidation: { similarityThreshold: 0.94 } });
    const first = await brain.consolidate();
    const second = await brain.consolidate({ similarityThreshold: 0.72 });
    const read = brain.db.prepare(
      'SELECT similarity_threshold FROM consolidation_metrics WHERE run_id = ?',
    );
    expect(read.get(first.runId).similarity_threshold).toBe(0.94);
    expect(read.get(second.runId).similarity_threshold).toBe(0.72);
  });

  it('rolls back all consolidation writes when a later cluster fails', async () => {
    await seedConsolidationCluster(brain, 'cluster alpha');
    await seedConsolidationCluster(brain, 'cluster beta');

    let callCount = 0;
    await expect(
      brain.consolidate({
        minClusterSize: 3,
        similarityThreshold: 0.99,
        extractPrinciple: cluster => {
          callCount++;
          if (callCount === 2) {
            throw new Error('principle extraction failed');
          }
          return { content: `principle for ${cluster[0].content}`, type: 'semantic' };
        },
      }),
    ).rejects.toThrow('principle extraction failed');

    expect(brain.db.prepare('SELECT COUNT(*) AS c FROM semantics').get().c).toBe(0);
    expect(brain.db.prepare('SELECT COUNT(*) AS c FROM procedures').get().c).toBe(0);
    expect(
      brain.db.prepare('SELECT COUNT(*) AS c FROM episodes WHERE consolidated = 1').get().c,
    ).toBe(0);

    const run = brain.db
      .prepare(
        `
      SELECT status FROM consolidation_runs
      ORDER BY started_at DESC
      LIMIT 1
    `,
      )
      .get();
    expect(run.status).toBe('failed');
  });

  it('emits consolidation event', async () => {
    let emitted = false;
    brain.on('consolidation', () => {
      emitted = true;
    });
    await brain.consolidate();
    expect(emitted).toBe(true);
  });

  it('returns introspection stats', async () => {
    await brain.encode({ content: 'Test', source: 'direct-observation' });
    const stats = brain.introspect();
    expect(stats.episodic).toBe(1);
  });

  it('rolls back consolidation', async () => {
    await brain.encode({ content: 'same', source: 'direct-observation' });
    await brain.encode({ content: 'same', source: 'tool-result' });
    await brain.encode({ content: 'same', source: 'told-by-user' });

    const result = await brain.consolidate({
      minClusterSize: 3,
      similarityThreshold: 0.99,
      extractPrinciple: () => ({ content: 'Principle', type: 'semantic' }),
    });
    brain.rollback(result.runId);

    const history = brain.consolidationHistory();
    const run = history.find(r => r.id === result.runId);
    expect(run.status).toBe('rolled_back');
  });

  it('applies decay', () => {
    const result = brain.decay();
    expect(result).toHaveProperty('totalEvaluated');
    expect(result).toHaveProperty('transitionedToDormant');
  });

  it('emits decay event', () => {
    let emitted = false;
    brain.on('decay', () => {
      emitted = true;
    });
    brain.decay();
    expect(emitted).toBe(true);
  });
});

describe('Audrey with LLM', () => {
  let brain;

  function seedSemanticContradiction(
    contradictionId,
    claimAId,
    claimBId,
    state = 'context_dependent',
  ) {
    const now = new Date().toISOString();
    for (const [id, content] of [
      [claimAId, `Claim ${claimAId}`],
      [claimBId, `Claim ${claimBId}`],
    ]) {
      brain.db
        .prepare(
          `INSERT INTO semantics (id, content, agent, state, conditions, created_at, evidence_count,
            supporting_count, source_type_diversity, evidence_episode_ids)
          VALUES (?, ?, ?, ?, '{"previous":"context"}', ?, 1, 1, 1, '[]')`,
        )
        .run(id, content, brain.agent, state, now);
    }
    brain.db
      .prepare(
        `INSERT INTO contradictions (
          id, claim_a_id, claim_a_type, claim_b_id, claim_b_type, state, created_at
        ) VALUES (?, ?, 'semantic', ?, 'semantic', 'open', ?)`,
      )
      .run(contradictionId, claimAId, claimBId, now);
  }

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: TEST_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
      llm: {
        provider: 'mock',
        responses: {
          principleExtraction: {
            content: 'LLM-extracted principle',
            type: 'semantic',
            conditions: null,
          },
          contradictionDetection: {
            contradicts: false,
            explanation: 'No contradiction',
          },
          contextResolution: {
            resolution: 'context_dependent',
            conditions: { a: 'Context A', b: 'Context B' },
            explanation: 'Both valid in different contexts',
          },
        },
      },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('creates Audrey instance with LLM config', () => {
    expect(brain).toBeInstanceOf(Audrey);
    expect(brain.llmProvider).toBeDefined();
    expect(brain.llmProvider.modelName).toBe('mock-llm');
  });

  it('passes LLM provider to consolidation', async () => {
    await brain.encode({ content: 'same thing', source: 'direct-observation' });
    await brain.encode({ content: 'same thing', source: 'tool-result' });
    await brain.encode({ content: 'same thing', source: 'told-by-user' });

    const result = await brain.consolidate({
      minClusterSize: 3,
      similarityThreshold: 0.99,
    });

    expect(result.principlesExtracted).toBe(1);
    const sem = brain.db.prepare("SELECT content FROM semantics WHERE state = 'active'").get();
    expect(sem.content).toBe('LLM-extracted principle');
  });

  it.each(['keep', 'purge episode', 'forget semantic'])(
    'only publishes a current contradiction (%s)',
    async action => {
      // A cosine of 0.7 reaches the LLM check without automatic reinforcement.
      const query = [1, 0, 0, 0, 0, 0, 0, 0];
      const vec = brain.embeddingProvider.vectorToBuffer([0.7, Math.sqrt(0.51), 0, 0, 0, 0, 0, 0]);
      brain.db
        .prepare(
          `INSERT INTO semantics (id,content,agent,embedding,state,created_at)
      VALUES ('sem-test','existing knowledge',?,?,'active',?)`,
        )
        .run(brain.agent, vec, new Date().toISOString());
      brain.db
        .prepare(
          "INSERT INTO vec_semantics(id,agent,embedding,state) VALUES ('sem-test', ?, ?, 'active')",
        )
        .run(brain.agent, vec);
      brain.embeddingProvider.embed = async () => query;
      const listener = vi.fn();
      brain.on('contradiction', listener);
      const judge = vi.fn(async () => {
        if (action === 'purge episode')
          brain.forget(brain.pendingConsolidationIds()[0], { purge: true });
        if (action === 'forget semantic') brain.forget('sem-test');
        return { contradicts: true, resolution: 'new_wins', explanation: 'changed' };
      });
      brain.llmProvider.json = judge;
      const id = await brain.encode({
        content: 'new claim',
        source: 'told-by-user',
        waitForConsolidation: true,
      });
      expect(judge).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(action === 'keep' ? 1 : 0);
      const rows = brain.db.prepare('SELECT claim_a_id,claim_b_id FROM contradictions').all();
      expect(rows).toEqual(action === 'keep' ? [{ claim_a_id: 'sem-test', claim_b_id: id }] : []);
      expect(brain.db.prepare("SELECT state FROM semantics WHERE id='sem-test'").get().state).toBe(
        action === 'keep' ? 'disputed' : action === 'forget semantic' ? 'superseded' : 'active',
      );
    },
  );

  it.each(['purge', 'forget', 'another resolution'])(
    'discards a stale truth verdict after %s',
    async action => {
      seedSemanticContradiction('conflict', 'left', 'right', 'disputed');
      brain.llmProvider.json = async () => {
        if (action === 'another resolution')
          brain.db
            .prepare(
              "UPDATE contradictions SET state='resolved', resolution='earlier decision' WHERE id='conflict'",
            )
            .run();
        else brain.forget('left', { purge: action === 'purge' });
        return { resolution: 'a_wins', explanation: 'late answer' };
      };
      await expect(brain.resolveTruth('conflict')).rejects.toThrow(/changed|not found/i);
      expect(brain.db.prepare("SELECT state FROM semantics WHERE id='right'").get().state).toBe(
        'disputed',
      );
      if (action === 'forget')
        expect(brain.db.prepare("SELECT state FROM semantics WHERE id='left'").get().state).toBe(
          'superseded',
        );
      if (action === 'another resolution')
        expect(
          brain.db.prepare("SELECT resolution FROM contradictions WHERE id='conflict'").get()
            .resolution,
        ).toBe('earlier decision');
    },
  );

  it('resolves truth on open contradiction via LLM', async () => {
    brain.db
      .prepare(
        `INSERT INTO contradictions (id, claim_a_id, claim_a_type, claim_b_id, claim_b_type,
      state, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run('con-1', 'sem-a', 'semantic', 'ep-b', 'episodic', new Date().toISOString());

    brain.db
      .prepare(
        `INSERT INTO semantics (id, content, agent, state, created_at, evidence_count,
      supporting_count, source_type_diversity, evidence_episode_ids)
      VALUES (?, ?, ?, 'active', ?, 1, 1, 1, '[]')`,
      )
      .run('sem-a', 'Claim A content', brain.agent, new Date().toISOString());
    brain.db
      .prepare(
        `INSERT INTO episodes (id, content, agent, source, source_reliability, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'ep-b',
        'Claim B content',
        brain.agent,
        'direct-observation',
        0.95,
        new Date().toISOString(),
      );

    const result = await brain.resolveTruth('con-1');
    expect(result.resolution).toBe('context_dependent');
    expect(result.conditions).toBeDefined();

    const row = brain.db.prepare('SELECT state FROM contradictions WHERE id = ?').get('con-1');
    expect(row.state).toBe('context_dependent');
    expect(brain.db.prepare('SELECT state FROM semantics WHERE id = ?').get('sem-a').state).toBe(
      'context_dependent',
    );
  });

  it('marks both semantic claims context-dependent with their resolution conditions', async () => {
    const now = new Date().toISOString();
    brain.db
      .prepare(
        `INSERT INTO semantics (id, content, agent, state, created_at, evidence_count,
          supporting_count, source_type_diversity, evidence_episode_ids)
        VALUES (?, ?, ?, 'disputed', ?, 1, 1, 1, '[]')`,
      )
      .run('sem-context-a', 'Claim A context', brain.agent, now);
    brain.db
      .prepare(
        `INSERT INTO semantics (id, content, agent, state, created_at, evidence_count,
          supporting_count, source_type_diversity, evidence_episode_ids)
        VALUES (?, ?, ?, 'disputed', ?, 1, 1, 1, '[]')`,
      )
      .run('sem-context-b', 'Claim B context', brain.agent, now);
    brain.db
      .prepare(
        `INSERT INTO contradictions (
          id, claim_a_id, claim_a_type, claim_b_id, claim_b_type, state, created_at
        ) VALUES (?, ?, 'semantic', ?, 'semantic', 'open', ?)`,
      )
      .run('con-context-both', 'sem-context-a', 'sem-context-b', now);

    await brain.resolveTruth('con-context-both');

    const rows = brain.db
      .prepare('SELECT id, state, conditions FROM semantics WHERE id IN (?, ?) ORDER BY id')
      .all('sem-context-a', 'sem-context-b');
    expect(rows.map(row => row.state)).toEqual(['context_dependent', 'context_dependent']);
    expect(rows.map(row => JSON.parse(row.conditions))).toEqual([
      { a: 'Context A', b: 'Context B' },
      { a: 'Context A', b: 'Context B' },
    ]);
  });

  it('refuses to send a private claim to the LLM provider', async () => {
    const now = new Date().toISOString();
    brain.db
      .prepare(
        `INSERT INTO semantics (id, content, agent, state, created_at, evidence_count,
          supporting_count, source_type_diversity, evidence_episode_ids, "private")
        VALUES (?, ?, ?, 'disputed', ?, 1, 1, 1, '[]', 1)`,
      )
      .run('sem-private-claim', 'Private claim content', brain.agent, now);
    brain.db
      .prepare(
        `INSERT INTO episodes (
          id, content, agent, source, source_reliability, created_at
        ) VALUES (?, ?, ?, 'direct-observation', 0.95, ?)`,
      )
      .run('ep-public-claim', 'Public claim content', brain.agent, now);
    brain.db
      .prepare(
        `INSERT INTO contradictions (
          id, claim_a_id, claim_a_type, claim_b_id, claim_b_type, state, created_at
        ) VALUES (?, ?, 'semantic', ?, 'episodic', 'open', ?)`,
      )
      .run('con-private', 'sem-private-claim', 'ep-public-claim', now);

    await expect(brain.resolveTruth('con-private')).rejects.toThrow(/private/);
    // The contradiction stays open — nothing was resolved behind the refusal.
    expect(
      brain.db.prepare('SELECT state FROM contradictions WHERE id = ?').get('con-private').state,
    ).toBe('open');
  });

  it('activates the winning semantic claim and supersedes the losing episode', async () => {
    brain.llmProvider.responses.contextResolution = {
      resolution: 'a_wins',
      explanation: 'Claim A has stronger evidence',
    };
    const now = new Date().toISOString();
    brain.db
      .prepare(
        `INSERT INTO semantics (id, content, agent, state, created_at, evidence_count,
          supporting_count, source_type_diversity, evidence_episode_ids)
        VALUES (?, ?, ?, 'disputed', ?, 1, 1, 1, '[]')`,
      )
      .run('sem-winner', 'Winning semantic claim', brain.agent, now);
    brain.db
      .prepare(
        `INSERT INTO episodes (
          id, content, agent, source, source_reliability, created_at
        ) VALUES (?, ?, ?, 'direct-observation', 0.95, ?)`,
      )
      .run('ep-loser', 'Losing episodic claim', brain.agent, now);
    brain.db
      .prepare(
        `INSERT INTO contradictions (
          id, claim_a_id, claim_a_type, claim_b_id, claim_b_type, state, created_at
        ) VALUES (?, ?, 'semantic', ?, 'episodic', 'open', ?)`,
      )
      .run('con-winner', 'sem-winner', 'ep-loser', now);

    await brain.resolveTruth('con-winner');

    expect(
      brain.db.prepare('SELECT state FROM semantics WHERE id = ?').get('sem-winner').state,
    ).toBe('active');
    expect(
      brain.db.prepare('SELECT superseded_by FROM episodes WHERE id = ?').get('ep-loser')
        .superseded_by,
    ).toBe('sem-winner');
  });

  it.each([
    ['a_wins', 'sem-resolution-a', 'sem-resolution-b'],
    ['b_wins', 'sem-resolution-b', 'sem-resolution-a'],
  ])(
    '%s activates the winning semantic claim, supersedes the loser, and clears stale conditions',
    async (resolution, winnerId, loserId) => {
      brain.llmProvider.responses.contextResolution = {
        resolution,
        conditions: null,
        explanation: `${winnerId} has stronger evidence`,
      };
      seedSemanticContradiction(`con-${resolution}`, 'sem-resolution-a', 'sem-resolution-b');

      await brain.resolveTruth(`con-${resolution}`);

      expect(
        brain.db.prepare('SELECT state, conditions FROM semantics WHERE id = ?').get(winnerId),
      ).toEqual({ state: 'active', conditions: null });
      expect(
        brain.db.prepare('SELECT state, conditions FROM semantics WHERE id = ?').get(loserId),
      ).toEqual({ state: 'superseded', conditions: null });
      expect(
        brain.db
          .prepare('SELECT state, resolution, resolved_at FROM contradictions WHERE id = ?')
          .get(`con-${resolution}`),
      ).toMatchObject({
        state: 'resolved',
        resolution: JSON.stringify({
          resolution,
          explanation: `${winnerId} has stronger evidence`,
        }),
      });
    },
  );

  it.each([
    {
      resolution: 'context_dependent',
      conditions: null,
      explanation: 'Claims differ by context',
    },
    {
      resolution: 'context_dependent',
      explanation: 'Claims differ by context',
    },
    {
      resolution: 'context_dependent',
      conditions: {},
      explanation: 'Claims differ by context',
    },
  ])(
    'rejects context-dependent resolution without non-empty conditions %# without mutation',
    async response => {
      brain.llmProvider.responses.contextResolution = response;
      seedSemanticContradiction(
        'con-invalid-context',
        'sem-invalid-context-a',
        'sem-invalid-context-b',
        'disputed',
      );
      const claimsBefore = brain.db
        .prepare('SELECT id, state, conditions FROM semantics WHERE id IN (?, ?) ORDER BY id')
        .all('sem-invalid-context-a', 'sem-invalid-context-b');
      const contradictionBefore = brain.db
        .prepare('SELECT state, resolution, resolved_at FROM contradictions WHERE id = ?')
        .get('con-invalid-context');

      await expect(brain.resolveTruth('con-invalid-context')).rejects.toThrow(
        /Invalid truth resolution/,
      );

      expect(
        brain.db
          .prepare('SELECT id, state, conditions FROM semantics WHERE id IN (?, ?) ORDER BY id')
          .all('sem-invalid-context-a', 'sem-invalid-context-b'),
      ).toEqual(claimsBefore);
      expect(
        brain.db
          .prepare('SELECT state, resolution, resolved_at FROM contradictions WHERE id = ?')
          .get('con-invalid-context'),
      ).toEqual(contradictionBefore);
    },
  );

  it.each([
    null,
    [],
    { resolution: 'unknown', explanation: 'Unsupported resolution' },
    { resolution: 'a_wins', explanation: '   ' },
    { resolution: 'b_wins', explanation: 'Valid explanation', conditions: [] },
  ])('rejects malformed truth resolution %# without mutating stored truth', async response => {
    brain.llmProvider.responses.contextResolution = response;
    seedSemanticContradiction('con-invalid', 'sem-invalid-a', 'sem-invalid-b', 'disputed');
    const claimsBefore = brain.db
      .prepare('SELECT id, state, conditions FROM semantics WHERE id IN (?, ?) ORDER BY id')
      .all('sem-invalid-a', 'sem-invalid-b');
    const contradictionBefore = brain.db
      .prepare('SELECT state, resolution, resolved_at FROM contradictions WHERE id = ?')
      .get('con-invalid');

    await expect(brain.resolveTruth('con-invalid')).rejects.toThrow(/Invalid truth resolution/);

    expect(
      brain.db
        .prepare('SELECT id, state, conditions FROM semantics WHERE id IN (?, ?) ORDER BY id')
        .all('sem-invalid-a', 'sem-invalid-b'),
    ).toEqual(claimsBefore);
    expect(
      brain.db
        .prepare('SELECT state, resolution, resolved_at FROM contradictions WHERE id = ?')
        .get('con-invalid'),
    ).toEqual(contradictionBefore);
  });

  it('rolls back all truth state changes when retiring the loser fails', async () => {
    brain.llmProvider.responses.contextResolution = {
      resolution: 'a_wins',
      explanation: 'Claim A has stronger evidence',
    };
    const now = new Date().toISOString();
    for (const [id, content] of [
      ['sem-tx-a', 'Transactional claim A'],
      ['sem-tx-b', 'Transactional claim B'],
    ]) {
      brain.db
        .prepare(
          `INSERT INTO semantics (id, content, agent, state, created_at, evidence_count,
            supporting_count, source_type_diversity, evidence_episode_ids)
          VALUES (?, ?, ?, 'disputed', ?, 1, 1, 1, '[]')`,
        )
        .run(id, content, brain.agent, now);
    }
    brain.db
      .prepare(
        `INSERT INTO contradictions (
          id, claim_a_id, claim_a_type, claim_b_id, claim_b_type, state, created_at
        ) VALUES (?, ?, 'semantic', ?, 'semantic', 'open', ?)`,
      )
      .run('con-tx', 'sem-tx-a', 'sem-tx-b', now);
    brain.db.exec(`
      CREATE TRIGGER fail_truth_loser_update
      BEFORE UPDATE OF state ON semantics
      WHEN OLD.id = 'sem-tx-b' AND NEW.state = 'superseded'
      BEGIN
        SELECT RAISE(ABORT, 'forced loser retirement failure');
      END;
    `);

    await expect(brain.resolveTruth('con-tx')).rejects.toThrow('forced loser retirement failure');

    expect(
      brain.db.prepare('SELECT state FROM contradictions WHERE id = ?').get('con-tx').state,
    ).toBe('open');
    expect(brain.db.prepare('SELECT state FROM semantics WHERE id = ?').get('sem-tx-a').state).toBe(
      'disputed',
    );
  });
});

describe('procedural consolidation routing', () => {
  let brain;
  const ROUTING_DIR = './test-audrey-routing';

  async function seedCluster(content = 'same routing observation') {
    await brain.encode({ content, source: 'direct-observation' });
    await brain.encode({ content, source: 'tool-result' });
    await brain.encode({ content, source: 'told-by-user' });
  }

  beforeEach(() => {
    if (existsSync(ROUTING_DIR)) rmSync(ROUTING_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: ROUTING_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(ROUTING_DIR)) rmSync(ROUTING_DIR, { recursive: true });
  });

  it('routes procedural principles to procedures and makes them recallable', async () => {
    const conditions = { trigger: 'stripe_429', strategy: 'exponential_backoff' };
    const principleContent = 'When Stripe returns 429, retry with exponential backoff';

    await seedCluster();

    const result = await brain.consolidate({
      minClusterSize: 3,
      similarityThreshold: 0.99,
      extractPrinciple: () => ({
        content: principleContent,
        type: 'procedural',
        conditions,
      }),
    });

    expect(result.principlesExtracted).toBe(1);
    expect(result.semanticsCreated).toBe(0);
    expect(result.proceduresCreated).toBe(1);
    expect(brain.db.prepare('SELECT COUNT(*) as c FROM semantics').get().c).toBe(0);

    const procedure = brain.db
      .prepare("SELECT id, content, trigger_conditions FROM procedures WHERE state = 'active'")
      .get();
    expect(procedure.content).toBe(principleContent);
    expect(JSON.parse(procedure.trigger_conditions)).toEqual(conditions);

    const vecRow = brain.db.prepare('SELECT id FROM vec_procedures WHERE id = ?').get(procedure.id);
    expect(vecRow).toEqual({ id: procedure.id });

    const results = await brain.recall(principleContent, { types: ['procedural'] });
    const recalled = results.find(r => r.id === procedure.id);
    expect(recalled).toBeDefined();
    expect(recalled.type).toBe('procedural');
    expect(recalled.content).toBe(principleContent);
  });

  it('routes semantic principles to semantics and reports counts', async () => {
    const principleContent = 'Stripe rate limits require backoff';

    await seedCluster();

    const result = await brain.consolidate({
      minClusterSize: 3,
      similarityThreshold: 0.99,
      extractPrinciple: () => ({
        content: principleContent,
        type: 'semantic',
      }),
    });

    expect(result.principlesExtracted).toBe(1);
    expect(result.semanticsCreated).toBe(1);
    expect(result.proceduresCreated).toBe(0);
    expect(brain.db.prepare('SELECT COUNT(*) as c FROM procedures').get().c).toBe(0);

    const semantic = brain.db
      .prepare("SELECT id, content FROM semantics WHERE state = 'active'")
      .get();
    expect(semantic.content).toBe(principleContent);

    const vecRow = brain.db.prepare('SELECT id FROM vec_semantics WHERE id = ?').get(semantic.id);
    expect(vecRow).toEqual({ id: semantic.id });
  });

  it('routes mixed clusters across semantic and procedural memories', async () => {
    await seedCluster('retry workflow cluster');
    await seedCluster('rate limit pattern cluster');

    const result = await brain.consolidate({
      minClusterSize: 3,
      similarityThreshold: 0.99,
      extractPrinciple: episodes => {
        if (episodes[0].content === 'retry workflow cluster') {
          return {
            content: 'When retries fail, add jitter before the next retry',
            type: 'procedural',
            conditions: { trigger: 'repeated retry failures' },
          };
        }

        return {
          content: 'Repeated 429s usually indicate a burst limit has been reached',
          type: 'semantic',
        };
      },
    });

    expect(result.clustersFound).toBe(2);
    expect(result.principlesExtracted).toBe(2);
    expect(result.semanticsCreated).toBe(1);
    expect(result.proceduresCreated).toBe(1);
    expect(brain.db.prepare('SELECT COUNT(*) as c FROM semantics').get().c).toBe(1);
    expect(brain.db.prepare('SELECT COUNT(*) as c FROM procedures').get().c).toBe(1);

    const procedure = brain.db
      .prepare('SELECT id, trigger_conditions FROM procedures WHERE content = ?')
      .get('When retries fail, add jitter before the next retry');
    expect(JSON.parse(procedure.trigger_conditions)).toEqual({
      trigger: 'repeated retry failures',
    });

    const results = await brain.recall('add jitter before the next retry', {
      types: ['procedural'],
      includeProvenance: true,
    });
    const recalled = results.find(r => r.id === procedure.id);
    expect(recalled).toBeDefined();
    expect(recalled.type).toBe('procedural');
  });
});

describe('dream()', () => {
  let brain;
  const DREAM_DIR = './test-audrey-dream';

  async function seedCluster(content = 'same dream observation') {
    await brain.encode({ content, source: 'direct-observation' });
    await brain.encode({ content, source: 'tool-result' });
    await brain.encode({ content, source: 'told-by-user' });
  }

  beforeEach(() => {
    if (existsSync(DREAM_DIR)) rmSync(DREAM_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: DREAM_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(DREAM_DIR)) rmSync(DREAM_DIR, { recursive: true });
  });

  it('runs consolidation and decay and returns combined results', async () => {
    await seedCluster();

    const result = await brain.dream({
      minClusterSize: 3,
      similarityThreshold: 0.99,
      dormantThreshold: 0.2,
    });

    expect(result).toHaveProperty('consolidation');
    expect(result).toHaveProperty('decay');
    expect(result).toHaveProperty('stats');
    expect(result.consolidation.status).toBe('completed');
    expect(result.consolidation.principlesExtracted).toBe(1);
    expect(result.decay).toHaveProperty('totalEvaluated');
    expect(result.decay).toHaveProperty('transitionedToDormant');
    expect(result.stats.semantic).toBe(1);
    expect(result.stats.totalConsolidationRuns).toBe(1);
  });

  it('emits dream event', async () => {
    await seedCluster('same dream event observation');

    let emitted;
    brain.on('dream', result => {
      emitted = result;
    });

    const result = await brain.dream({
      minClusterSize: 3,
      similarityThreshold: 0.99,
    });

    expect(emitted).toEqual(result);
    expect(emitted.consolidation.principlesExtracted).toBe(1);
  });

  it('works with defaults', async () => {
    await seedCluster('same default dream observation');

    const result = await brain.dream();

    expect(result.consolidation.status).toBe('completed');
    expect(result.consolidation.principlesExtracted).toBe(1);
    expect(result.decay.timestamp).toBeDefined();
    expect(result.stats.totalConsolidationRuns).toBe(1);
  });

  it('passes through custom options', async () => {
    const consolidateSpy = vi.spyOn(brain, 'consolidate').mockResolvedValue({
      runId: 'run-1',
      episodesEvaluated: 0,
      clustersFound: 0,
      principlesExtracted: 0,
      semanticsCreated: 0,
      proceduresCreated: 0,
      status: 'completed',
    });
    const decaySpy = vi.spyOn(brain, 'decay').mockReturnValue({
      totalEvaluated: 0,
      transitionedToDormant: 0,
      timestamp: '2026-03-07T00:00:00.000Z',
    });
    vi.spyOn(brain, 'introspect').mockReturnValue({
      episodic: 0,
      semantic: 0,
      procedural: 0,
      causalLinks: 0,
      dormant: 0,
      contradictions: { open: 0, resolved: 0, context_dependent: 0, reopened: 0 },
      lastConsolidation: null,
      totalConsolidationRuns: 0,
    });

    await brain.dream({
      minClusterSize: 4,
      similarityThreshold: 0.91,
      dormantThreshold: 0.27,
    });

    expect(consolidateSpy).toHaveBeenCalledWith({
      minClusterSize: 4,
      similarityThreshold: 0.91,
      agent: brain.agent,
    });
    expect(decaySpy).toHaveBeenCalledWith({
      dormantThreshold: 0.27,
      agent: brain.agent,
    });
  });
});

describe('confidence config', () => {
  let audrey;
  const CONF_DIR = './test-confidence-config';

  beforeEach(() => {
    if (existsSync(CONF_DIR)) rmSync(CONF_DIR, { recursive: true });
  });

  afterEach(() => {
    audrey?.close();
    if (existsSync(CONF_DIR)) rmSync(CONF_DIR, { recursive: true });
  });

  it('passes custom weights through to recall', async () => {
    audrey = new Audrey({
      dataDir: CONF_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
      confidence: {
        weights: { source: 1.0, evidence: 0, recency: 0, retrieval: 0 },
      },
    });
    await audrey.encode({ content: 'test memory', source: 'direct-observation' });
    const results = await audrey.recall('test', { types: ['episodic'] });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].confidence).toBeCloseTo(0.95, 1);
  });

  it('passes custom halfLives through to decay', async () => {
    audrey = new Audrey({
      dataDir: CONF_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
      confidence: {
        halfLives: { episodic: 7, semantic: 1, procedural: 90 },
      },
    });

    const now = new Date();
    const tenDaysAgo = new Date(now - 10 * 86400000).toISOString();
    audrey.db
      .prepare(
        `
      INSERT INTO semantics (id, content, state, supporting_count, contradicting_count,
        retrieval_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run('sem-hl', 'Half-life test', 'active', 1, 2, 0, tenDaysAgo);

    audrey.decay({ dormantThreshold: 0.5 });
    const row = audrey.db.prepare('SELECT state FROM semantics WHERE id = ?').get('sem-hl');
    expect(row.state).toBe('dormant');
  });
});

describe('Audrey batch and streaming', () => {
  let brain;

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: TEST_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('encodeBatch encodes multiple episodes in one call', async () => {
    const ids = await brain.encodeBatch([
      { content: 'Observation A', source: 'direct-observation' },
      { content: 'Observation B', source: 'tool-result' },
      { content: 'Observation C', source: 'told-by-user' },
    ]);
    expect(ids.length).toBe(3);
    const count = brain.db.prepare('SELECT COUNT(*) as c FROM episodes').get().c;
    expect(count).toBe(3);
  });

  it('encodeBatch validates content', async () => {
    await expect(
      brain.encodeBatch([{ content: '', source: 'direct-observation' }]),
    ).rejects.toThrow('content must be a non-empty string');
  });

  it('recallStream yields results as async generator', async () => {
    await brain.encode({ content: 'Test memory', source: 'direct-observation' });
    const results = [];
    for await (const memory of brain.recallStream('test', { limit: 5 })) {
      results.push(memory);
    }
    expect(results.length).toBeGreaterThan(0);
  });

  it('recallStream supports early break', async () => {
    await brain.encode({ content: 'Memory A', source: 'direct-observation' });
    await brain.encode({ content: 'Memory B', source: 'tool-result' });
    let count = 0;
    for await (const _memory of brain.recallStream('memory', { limit: 10 })) {
      count++;
      if (count >= 1) break;
    }
    expect(count).toBe(1);
  });
});

describe('encodeBatch', () => {
  let brain;

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: TEST_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('encodes all episodes and returns IDs', async () => {
    const ids = await brain.encodeBatch([
      { content: 'First observation', source: 'direct-observation' },
      { content: 'Second observation', source: 'told-by-user' },
      { content: 'Third observation', source: 'tool-result' },
    ]);

    expect(ids).toHaveLength(3);
    ids.forEach(id => expect(typeof id).toBe('string'));
  });

  it('rejects batch when an episode has invalid content', async () => {
    await expect(
      brain.encodeBatch([
        { content: 'Valid episode', source: 'direct-observation' },
        { content: '', source: 'direct-observation' },
        { content: 'Another valid', source: 'told-by-user' },
      ]),
    ).rejects.toThrow('content must be a non-empty string');
  });

  it('returns an empty list for an empty batch', async () => {
    await expect(brain.encodeBatch([])).resolves.toEqual([]);
  });

  it('rolls back the whole batch, links, indexes and notifications on a late write error', async () => {
    const original = await brain.encode({
      content: 'original',
      source: 'inference',
      waitForConsolidation: true,
    });
    const notified = vi.fn();
    for (const name of ['encode', 'redaction', 'post-encode-complete']) brain.on(name, notified);
    await expect(
      brain.encodeBatch([
        { content: 'replacement', source: 'told-by-user', supersedes: original },
        { content: 'second correction', source: 'inference', supersedes: 'missing' },
      ]),
    ).rejects.toThrow(/supersedes/);
    await brain.waitForIdle();
    expect(notified).not.toHaveBeenCalled();
    expect(brain.db.prepare('SELECT id, superseded_by FROM episodes').all()).toEqual([
      { id: original, superseded_by: null },
    ]);
    for (const table of ['vec_episodes', 'fts_episodes']) {
      expect(brain.db.prepare(`SELECT id FROM ${table}`).all()).toEqual([{ id: original }]);
    }
  });

  it('publishes each event after the full batch is visible', async () => {
    const seen = [];
    brain.on('encode', ({ id }) =>
      seen.push([id, brain.db.inTransaction, brain.introspect().episodic]),
    );
    const ids = await brain.encodeBatch([
      { content: 'first', source: 'told-by-user' },
      { content: 'second', source: 'tool-result', waitForConsolidation: true },
    ]);
    expect(seen).toEqual(ids.map(id => [id, false, 2]));
    expect(brain.pendingConsolidationIds()).toEqual([]);
  });

  it.each([
    { source: 'not-a-source' },
    { salience: NaN },
    { tags: [5] },
    { affect: { arousal: NaN } },
  ])('validates %j before calling the provider', async bad => {
    const provider = vi.spyOn(brain.embeddingProvider, 'embedBatch');
    await expect(
      brain.encodeBatch([
        { content: 'first', source: 'inference' },
        { content: 'bad input', source: 'inference', ...bad },
      ]),
    ).rejects.toThrow();
    expect(provider).not.toHaveBeenCalled();
    expect(brain.introspect().episodic).toBe(0);
  });

  it('rejects the whole batch before writing when a later item has bad context', async () => {
    await expect(
      brain.encodeBatch([
        { content: 'Stored before the bad item', source: 'direct-observation' },
        { content: 'Bad context', source: 'direct-observation', context: { attempt: 3 } },
      ]),
    ).rejects.toThrow('context must be an object containing only string values');
    await expect(
      brain.encodeBatch([
        { content: 'Stored before the bad item', source: 'direct-observation' },
        { content: 'Bad causal', source: 'direct-observation', causal: { trigger: 7 } },
      ]),
    ).rejects.toThrow('causal must contain string trigger and consequence values');
    await expect(
      brain.encodeBatch([
        { content: 'Stored before the bad item', source: 'direct-observation' },
        { content: 'Bad supersedes', source: 'direct-observation', supersedes: '  ' },
      ]),
    ).rejects.toThrow('supersedes must be a non-empty episode id');
    expect(brain.db.prepare('SELECT COUNT(*) AS c FROM episodes').get().c).toBe(0);
  });

  it('uses provider-level embedBatch instead of per-episode embed calls', async () => {
    class CountingBatchProvider {
      dimensions = 8;
      modelName = 'counting-batch';
      modelVersion = 'test';
      embedCalls = 0;
      embedBatchCalls = 0;

      async embed() {
        this.embedCalls++;
        throw new Error('encodeBatch should not call embed per episode');
      }

      async embedBatch(texts) {
        this.embedBatchCalls++;
        return texts.map((text, index) =>
          Array.from({ length: this.dimensions }, (_, i) => ((text.length + index + i) % 11) / 11),
        );
      }

      vectorToBuffer(vector) {
        const buffer = Buffer.alloc(vector.length * 4);
        vector.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
        return buffer;
      }

      bufferToVector(buffer) {
        const vector = [];
        for (let i = 0; i < buffer.length; i += 4) vector.push(buffer.readFloatLE(i));
        return vector;
      }
    }

    const provider = new CountingBatchProvider();
    brain.embeddingProvider = provider;

    await brain.encodeBatch([
      { content: 'Batch provider first memory', source: 'direct-observation' },
      { content: 'Batch provider second memory', source: 'tool-result' },
      { content: 'Batch provider third memory', source: 'told-by-user' },
    ]);

    expect(provider.embedBatchCalls).toBe(1);
    expect(provider.embedCalls).toBe(0);
  });
});

describe('lazy migration', () => {
  const MIGRATE_DIR = './test-audrey-migrate';

  afterEach(() => {
    if (existsSync(MIGRATE_DIR)) rmSync(MIGRATE_DIR, { recursive: true });
  });

  it('re-embeds episodes on first encode after dimension change', async () => {
    const brain1 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await brain1.encode({ content: 'existing memory', source: 'direct-observation' });
    brain1.close();

    const brain2 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 16 },
    });

    let migrationEvent = null;
    brain2.on('migration', counts => {
      migrationEvent = counts;
    });

    await brain2.encode({ content: 'new memory', source: 'told-by-user' });

    expect(migrationEvent).not.toBeNull();
    expect(migrationEvent.episodes).toBe(1);
    expect(brain2._migrationPending).toBe(false);

    const vecCount = brain2.db.prepare('SELECT COUNT(*) as c FROM vec_episodes').get().c;
    expect(vecCount).toBe(2);
    brain2.close();
  });

  it('re-embeds on first recall after dimension change', async () => {
    const brain1 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await brain1.encode({ content: 'test recall migration', source: 'direct-observation' });
    brain1.close();

    const brain2 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 16 },
    });

    let migrated = false;
    brain2.on('migration', () => {
      migrated = true;
    });

    await brain2.recall('test');
    expect(migrated).toBe(true);
    brain2.close();
  });

  it('only migrates once even with multiple operations', async () => {
    const brain1 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await brain1.encode({ content: 'first', source: 'direct-observation' });
    brain1.close();

    const brain2 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 16 },
    });

    let migrationCount = 0;
    brain2.on('migration', () => {
      migrationCount++;
    });

    await brain2.encode({ content: 'second', source: 'told-by-user' });
    await brain2.recall('test');
    await brain2.consolidate();

    expect(migrationCount).toBe(1);
    brain2.close();
  });

  it('re-embeds when vec tables are empty but stored embeddings still exist', async () => {
    const brain1 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await brain1.encode({ content: 'orphaned embedding', source: 'direct-observation' });
    brain1.close();

    const brain2 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 16 },
    });
    brain2.close();

    const brain3 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 16 },
    });

    expect(brain3._migrationPending).toBe(true);

    let migrated = false;
    brain3.on('migration', () => {
      migrated = true;
    });

    const results = await brain3.recall('orphaned');
    const vecCount = brain3.db.prepare('SELECT COUNT(*) as c FROM vec_episodes').get().c;

    expect(migrated).toBe(true);
    expect(vecCount).toBe(1);
    expect(results.length).toBeGreaterThan(0);

    brain3.close();
  });

  it('skips migration when dimensions unchanged', async () => {
    const brain1 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await brain1.encode({ content: 'same dims', source: 'direct-observation' });
    brain1.close();

    const brain2 = new Audrey({
      dataDir: MIGRATE_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });

    let migrated = false;
    brain2.on('migration', () => {
      migrated = true;
    });

    await brain2.encode({ content: 'still same', source: 'told-by-user' });
    expect(migrated).toBe(false);
    brain2.close();
  });
});

describe('filtered recall', () => {
  let brain;
  const FILTER_DIR = './test-filtered-recall';

  beforeEach(async () => {
    if (existsSync(FILTER_DIR)) rmSync(FILTER_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: FILTER_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await brain.encode({
      content: 'Debug observation',
      source: 'direct-observation',
      tags: ['debug'],
    });
    await brain.encode({ content: 'User preference', source: 'told-by-user', tags: ['prefs'] });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(FILTER_DIR)) rmSync(FILTER_DIR, { recursive: true });
  });

  it('filters by tags through Audrey.recall()', async () => {
    const results = await brain.recall('observation', { tags: ['debug'], types: ['episodic'] });
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) {
      expect(r.content).toContain('Debug');
    }
  });

  it('filters by source through Audrey.recall()', async () => {
    const results = await brain.recall('preference', {
      sources: ['told-by-user'],
      types: ['episodic'],
    });
    for (const r of results) {
      expect(r.source).toBe('told-by-user');
    }
  });

  it('filters work through recallStream too', async () => {
    const results = [];
    for await (const mem of brain.recallStream('observation', {
      tags: ['debug'],
      types: ['episodic'],
    })) {
      results.push(mem);
    }
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) {
      expect(r.content).toContain('Debug');
    }
  });
});

describe('forget and purge', () => {
  let brain;
  const FORGET_DIR = './test-forget-audrey';

  beforeEach(async () => {
    if (existsSync(FORGET_DIR)) rmSync(FORGET_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: FORGET_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(FORGET_DIR)) rmSync(FORGET_DIR, { recursive: true });
  });

  it('forgets a memory by ID', async () => {
    const id = await brain.encode({ content: 'Forget me', source: 'direct-observation' });
    const result = brain.forget(id);
    expect(result.type).toBe('episodic');

    const results = await brain.recall('forget me', { types: ['episodic'] });
    const found = results.find(r => r.id === id);
    expect(found).toBeUndefined();
  });

  it('emits forget event', async () => {
    const id = await brain.encode({ content: 'Event test', source: 'direct-observation' });
    let emitted = null;
    brain.on('forget', e => {
      emitted = e;
    });
    brain.forget(id);
    expect(emitted).not.toBeNull();
    expect(emitted.id).toBe(id);
  });

  it('forgets by query', async () => {
    await brain.encode({ content: 'Wrong information stored here', source: 'told-by-user' });
    const result = await brain.forgetByQuery('Wrong information stored here', {
      minSimilarity: 0.5,
    });
    expect(result).not.toBeNull();
    expect(result.type).toBe('episodic');
  });

  it('purges all forgotten and dormant memories', async () => {
    const id = await brain.encode({ content: 'To purge', source: 'direct-observation' });
    brain.forget(id);

    const result = brain.purge();
    expect(result.episodes).toBe(1);

    const ep = brain.db.prepare('SELECT * FROM episodes WHERE id = ?').get(id);
    expect(ep).toBeUndefined();
  });

  it('hard-deletes with purge flag', async () => {
    const id = await brain.encode({ content: 'Hard delete', source: 'direct-observation' });
    brain.forget(id, { purge: true });

    const ep = brain.db.prepare('SELECT * FROM episodes WHERE id = ?').get(id);
    expect(ep).toBeUndefined();
  });

  it('emits purge event', async () => {
    const id = await brain.encode({ content: 'Purge event test', source: 'direct-observation' });
    brain.forget(id);
    let emitted = null;
    brain.on('purge', e => {
      emitted = e;
    });
    brain.purge();
    expect(emitted).not.toBeNull();
    expect(emitted.episodes).toBe(1);
  });
});

describe('v0.7.0 biological modifiers', () => {
  const BIO_DIR = './test-bio-modifiers';

  afterEach(() => {
    if (existsSync(BIO_DIR)) rmSync(BIO_DIR, { recursive: true });
  });

  it('salience flows through encode to recall', async () => {
    const brain = new Audrey({
      dataDir: BIO_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await brain.encode({
      content: 'critical security update required immediately',
      source: 'told-by-user',
      salience: 1.0,
    });
    await brain.encode({
      content: 'minor style fix in documentation',
      source: 'told-by-user',
      salience: 0.0,
    });

    const results = await brain.recall('critical security update required immediately', {
      types: ['episodic'],
    });
    const critical = results.find(r => r.content.includes('critical'));
    expect(critical).toBeDefined();
    expect(critical.confidence).toBeGreaterThan(0);
    brain.close();
  });

  it('interference config defaults are applied', () => {
    const brain = new Audrey({ dataDir: BIO_DIR });
    expect(brain.interferenceConfig).toEqual({
      enabled: true,
      k: 5,
      threshold: 0.6,
      weight: 0.1,
    });
    brain.close();
  });

  it('custom interference config is accepted', () => {
    const brain = new Audrey({
      dataDir: BIO_DIR,
      interference: { enabled: false, k: 10, threshold: 0.8, weight: 0.2 },
    });
    expect(brain.interferenceConfig).toEqual({
      enabled: false,
      k: 10,
      threshold: 0.8,
      weight: 0.2,
    });
    brain.close();
  });

  it('high-salience episodic memory has higher confidence than low-salience', async () => {
    const brain = new Audrey({
      dataDir: BIO_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await brain.encode({
      content: 'high importance memory',
      source: 'told-by-user',
      salience: 1.0,
    });
    await brain.encode({ content: 'low importance memory', source: 'told-by-user', salience: 0.0 });

    const highResults = await brain.recall('high importance memory', { types: ['episodic'] });
    const lowResults = await brain.recall('low importance memory', { types: ['episodic'] });

    const high = highResults.find(r => r.content === 'high importance memory');
    const low = lowResults.find(r => r.content === 'low importance memory');

    expect(high).toBeDefined();
    expect(low).toBeDefined();
    // salience=1.0 gives modifier 1.5, salience=0.0 gives modifier 0.5
    expect(high.confidence).toBeGreaterThan(low.confidence);
    brain.close();
  });
});

describe('v0.8.0 context-dependent retrieval', () => {
  let brain;

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: TEST_DIR,
      agent: 'test-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('accepts context config', () => {
    const b = new Audrey({
      dataDir: TEST_DIR + '-ctx1',
      context: { enabled: true, weight: 0.5 },
    });
    expect(b.contextConfig.weight).toBe(0.5);
    expect(b.contextConfig.enabled).toBe(true);
    b.close();
    rmSync(TEST_DIR + '-ctx1', { recursive: true, force: true });
  });

  it('context is enabled by default', () => {
    expect(brain.contextConfig.enabled).toBe(true);
    expect(brain.contextConfig.weight).toBe(0.3);
  });

  it('passes context through encode', async () => {
    const id = await brain.encode({
      content: 'context encode test',
      source: 'direct-observation',
      context: { task: 'testing' },
    });
    const row = brain.db.prepare('SELECT context FROM episodes WHERE id = ?').get(id);
    expect(JSON.parse(row.context)).toEqual({ task: 'testing' });
  });

  it('context match boosts episodic recall score', async () => {
    await brain.encode({
      content: 'payment debugging memory',
      source: 'direct-observation',
      context: { task: 'debugging', domain: 'payments' },
    });

    const withCtx = await brain.recall('payment debugging memory', {
      types: ['episodic'],
      context: { task: 'debugging', domain: 'payments' },
    });
    const withoutCtx = await brain.recall('payment debugging memory', {
      types: ['episodic'],
    });

    const ctxResult = withCtx.find(r => r.content === 'payment debugging memory');
    const noCtxResult = withoutCtx.find(r => r.content === 'payment debugging memory');
    expect(ctxResult).toBeDefined();
    expect(noCtxResult).toBeDefined();
    expect(ctxResult.score).toBeGreaterThan(noCtxResult.score);
    expect(ctxResult.contextMatch).toBe(1.0);
  });

  it('recallStream also supports context', async () => {
    await brain.encode({
      content: 'stream context test memory',
      source: 'direct-observation',
      context: { task: 'streaming' },
    });

    const results = [];
    for await (const entry of brain.recallStream('stream context test memory', {
      types: ['episodic'],
      context: { task: 'streaming' },
    })) {
      results.push(entry);
    }
    const match = results.find(r => r.content === 'stream context test memory');
    expect(match).toBeDefined();
    expect(match.contextMatch).toBe(1.0);
  });

  it('respects context.enabled = false', async () => {
    const b = new Audrey({
      dataDir: TEST_DIR + '-ctx2',
      embedding: { provider: 'mock', dimensions: 8 },
      context: { enabled: false },
    });
    await b.encode({
      content: 'disabled context test',
      source: 'direct-observation',
      context: { task: 'testing' },
    });

    const results = await b.recall('disabled context test', {
      types: ['episodic'],
      context: { task: 'testing' },
    });
    const match = results.find(r => r.content === 'disabled context test');
    expect(match).toBeDefined();
    expect(match.contextMatch).toBeUndefined();

    b.close();
    rmSync(TEST_DIR + '-ctx2', { recursive: true, force: true });
  });
});

describe('interference on encode', () => {
  const INT_DIR = './test-interference-audrey';
  let brain;

  beforeEach(() => {
    if (existsSync(INT_DIR)) rmSync(INT_DIR, { recursive: true });
  });

  afterEach(() => {
    brain?.close();
    if (existsSync(INT_DIR)) rmSync(INT_DIR, { recursive: true });
  });

  it('emits interference event when new episode overlaps existing semantics', async () => {
    brain = new Audrey({
      dataDir: INT_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });

    const sharedContent = 'cats are obligate carnivores';
    const vec = await brain.embeddingProvider.embed(sharedContent);
    const vecBuf = brain.embeddingProvider.vectorToBuffer(vec);
    brain.db
      .prepare(
        `INSERT INTO semantics (id, content, embedding, state, evidence_count,
      supporting_count, source_type_diversity, created_at, evidence_episode_ids,
      interference_count, salience)
      VALUES (?, ?, ?, 'active', 1, 1, 1, ?, '[]', 0, 0.5)`,
      )
      .run('sem-int', sharedContent, vecBuf, new Date().toISOString());
    brain.db
      .prepare('INSERT INTO vec_semantics (id, agent, embedding, state) VALUES (?, ?, ?, ?)')
      .run('sem-int', 'default', vecBuf, 'active');

    const events = [];
    brain.on('interference', e => events.push(e));

    await brain.encode({ content: sharedContent, source: 'told-by-user' });
    await new Promise(r => setTimeout(r, 200));

    expect(events.length).toBeGreaterThan(0);
    expect(events[0]).toHaveProperty('episodeId');
    expect(events[0]).toHaveProperty('affected');
  });

  it('respects interference.enabled = false', async () => {
    brain = new Audrey({
      dataDir: INT_DIR,
      interference: { enabled: false },
    });
    const events = [];
    brain.on('interference', e => events.push(e));
    await brain.encode({ content: 'test memory', source: 'told-by-user' });
    await new Promise(r => setTimeout(r, 50));
    expect(events).toEqual([]);
  });

  it('accepts interference config', () => {
    brain = new Audrey({
      dataDir: INT_DIR,
      interference: { enabled: true, k: 3, threshold: 0.7, weight: 0.2 },
    });
    expect(brain.interferenceConfig.k).toBe(3);
    expect(brain.interferenceConfig.threshold).toBe(0.7);
    expect(brain.interferenceConfig.weight).toBe(0.2);
  });

  it('interference is enabled by default', () => {
    brain = new Audrey({ dataDir: INT_DIR });
    expect(brain.interferenceConfig.enabled).toBe(true);
  });
});

describe('v0.9.0 emotional memory', () => {
  const AFF_DIR = './test-affect-audrey';
  let brain;

  beforeEach(() => {
    if (existsSync(AFF_DIR)) rmSync(AFF_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: AFF_DIR,
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain?.close();
    if (existsSync(AFF_DIR)) rmSync(AFF_DIR, { recursive: true });
  });

  it('accepts affect config', () => {
    const b = new Audrey({
      dataDir: AFF_DIR + '-cfg',
      affect: {
        enabled: true,
        weight: 0.4,
        arousalWeight: 0.5,
        resonance: { k: 3, affectThreshold: 0.7 },
      },
    });
    expect(b.affectConfig.weight).toBe(0.4);
    expect(b.affectConfig.arousalWeight).toBe(0.5);
    expect(b.affectConfig.resonance.k).toBe(3);
    expect(b.affectConfig.resonance.affectThreshold).toBe(0.7);
    b.close();
    rmSync(AFF_DIR + '-cfg', { recursive: true, force: true });
  });

  it('affect is enabled by default', () => {
    expect(brain.affectConfig.enabled).toBe(true);
    expect(brain.affectConfig.weight).toBe(0.2);
    expect(brain.affectConfig.arousalWeight).toBe(0.3);
  });

  it('passes affect through encode', async () => {
    const id = await brain.encode({
      content: 'affect encode integration test',
      source: 'direct-observation',
      affect: { valence: 0.7, arousal: 0.6, label: 'curiosity' },
    });
    const row = brain.db.prepare('SELECT affect FROM episodes WHERE id = ?').get(id);
    expect(JSON.parse(row.affect)).toEqual({ valence: 0.7, arousal: 0.6, label: 'curiosity' });
  });

  it('mood boosts episodic recall score', async () => {
    await brain.encode({
      content: 'happy memory for mood test',
      source: 'inference',
      salience: 0.2,
      affect: { valence: 0.8, arousal: 0.3 },
    });

    const withMood = await brain.recall('happy memory for mood test', {
      types: ['episodic'],
      mood: { valence: 0.8, arousal: 0.3 },
    });
    const withoutMood = await brain.recall('happy memory for mood test', {
      types: ['episodic'],
    });

    const moodResult = withMood.find(r => r.content === 'happy memory for mood test');
    const noMoodResult = withoutMood.find(r => r.content === 'happy memory for mood test');
    expect(moodResult).toBeDefined();
    expect(noMoodResult).toBeDefined();
    expect(moodResult.score).toBeGreaterThan(noMoodResult.score);
    expect(moodResult.moodCongruence).toBeCloseTo(1.0);
  });

  it('recallStream also supports mood', async () => {
    await brain.encode({
      content: 'stream mood test memory',
      source: 'direct-observation',
      affect: { valence: 0.6, arousal: 0.7 },
    });

    const results = [];
    for await (const entry of brain.recallStream('stream mood test memory', {
      types: ['episodic'],
      mood: { valence: 0.6, arousal: 0.7 },
    })) {
      results.push(entry);
    }
    const match = results.find(r => r.content === 'stream mood test memory');
    expect(match).toBeDefined();
    expect(match.moodCongruence).toBeCloseTo(1.0);
  });

  it('emits resonance event for emotionally similar episodes', async () => {
    const resonances = [];
    brain.on('resonance', data => resonances.push(data));

    await brain.encode({
      content: 'first frustrating debugging session',
      source: 'direct-observation',
      affect: { valence: -0.4, arousal: 0.7, label: 'frustration' },
    });

    await brain.encode({
      content: 'first frustrating debugging session',
      source: 'direct-observation',
      affect: { valence: -0.3, arousal: 0.6, label: 'frustration' },
    });

    await new Promise(r => setTimeout(r, 200));

    expect(resonances.length).toBeGreaterThan(0);
    expect(resonances[0].episodeId).toBeDefined();
    expect(resonances[0].affect).toBeDefined();
    expect(resonances[0].echoes.length).toBeGreaterThan(0);
    expect(resonances[0].echoes[0].emotionalSimilarity).toBeGreaterThan(0.5);
  });

  it('respects affect.enabled = false', async () => {
    const b = new Audrey({
      dataDir: AFF_DIR + '-dis',
      affect: { enabled: false },
    });

    await b.encode({
      content: 'disabled affect test',
      source: 'direct-observation',
      affect: { valence: 0.5, arousal: 0.7 },
    });

    const results = await b.recall('disabled affect test', {
      types: ['episodic'],
      mood: { valence: 0.5, arousal: 0.7 },
    });
    const match = results.find(r => r.content === 'disabled affect test');
    expect(match).toBeDefined();
    expect(match.moodCongruence).toBeUndefined();

    b.close();
    rmSync(AFF_DIR + '-dis', { recursive: true, force: true });
  });

  it('arousal-salience coupling boosts encoding strength', async () => {
    const id = await brain.encode({
      content: 'high arousal memory for salience test',
      source: 'direct-observation',
      salience: 0.5,
      affect: { valence: 0.3, arousal: 0.7 },
    });
    const row = brain.db.prepare('SELECT salience FROM episodes WHERE id = ?').get(id);
    expect(row.salience).toBeGreaterThan(0.5);
  });
});

describe('reflect()', () => {
  it('encodes memories returned by LLM, respecting private flag', async () => {
    const tmpDir = join(tmpdir(), `audrey-reflect-test-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
      llm: { provider: 'mock' },
    });
    audrey.llmProvider = {
      chat: async () =>
        JSON.stringify({
          memories: [
            {
              content: 'user likes TypeScript',
              source: 'told-by-user',
              salience: 0.7,
              tags: ['prefs'],
              private: false,
              affect: null,
            },
            {
              content: 'I felt energized',
              source: 'direct-observation',
              salience: 0.6,
              tags: ['self'],
              private: true,
              affect: { valence: 0.7, arousal: 0.5, label: 'energy' },
            },
          ],
        }),
    };

    const result = await audrey.reflect([{ role: 'user', content: 'I prefer TypeScript' }]);
    expect(result.encoded).toBe(2);
    expect(result.memories).toHaveLength(2);

    const publicResults = await audrey.recall('TypeScript preferences', { limit: 10 });
    expect(publicResults.some(r => r.content.includes('TypeScript'))).toBe(true);

    const defaultResults = await audrey.recall('energized', { limit: 10 });
    expect(defaultResults.some(r => r.content.includes('energized'))).toBe(false);

    audrey.close();
  });

  it('uses the standard LLM completion interface for reflection', async () => {
    const tmpDir = join(tmpdir(), `audrey-reflect-complete-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
      llm: {
        provider: 'mock',
        responses: {
          memoryReflection: {
            memories: [
              {
                content: 'reflection via complete works',
                source: 'inference',
                salience: 0.6,
                tags: ['reflect'],
              },
            ],
          },
        },
      },
    });

    const result = await audrey.reflect([
      { role: 'assistant', content: 'I should remember this.' },
    ]);
    expect(result.encoded).toBe(1);
    const row = audrey.db
      .prepare(
        "SELECT content, source FROM episodes WHERE content = 'reflection via complete works'",
      )
      .get();
    expect(row.source).toBe('inference');

    audrey.close();
  });

  it('returns skipped when no llmProvider configured', async () => {
    const tmpDir = join(tmpdir(), `audrey-reflect-nollm-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    const result = await audrey.reflect([{ role: 'user', content: 'hi' }]);
    expect(result.encoded).toBe(0);
    expect(result.skipped).toBe('no llm provider');
    audrey.close();
  });
});

describe('greeting()', () => {
  it('returns structured briefing with recent memories', async () => {
    const tmpDir = join(tmpdir(), `audrey-greeting-test-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await audrey.encode({
      content: 'user likes TypeScript',
      source: 'told-by-user',
      salience: 0.7,
    });
    await audrey.encode({
      content: 'felt excited about memory work',
      source: 'direct-observation',
      salience: 0.8,
      private: true,
      affect: { valence: 0.8, arousal: 0.6, label: 'excitement' },
    });

    const briefing = await audrey.greeting();
    expect(briefing.recent).toBeInstanceOf(Array);
    expect(briefing.recent.length).toBeGreaterThanOrEqual(1);
    expect(briefing.principles).toBeInstanceOf(Array);
    expect(briefing.mood).toHaveProperty('valence');
    expect(briefing.mood).toHaveProperty('arousal');
    expect(briefing.unresolved).toBeInstanceOf(Array);
    expect(briefing.identity).toBeInstanceOf(Array);
    audrey.close();
  });

  it('returns identity (private) memories separately', async () => {
    const tmpDir = join(tmpdir(), `audrey-greeting-id-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await audrey.encode({
      content: 'I feel genuine curiosity',
      source: 'direct-observation',
      private: true,
      salience: 0.9,
    });
    await audrey.encode({ content: 'project uses sqlite', source: 'tool-result', salience: 0.5 });

    const briefing = await audrey.greeting();
    expect(briefing.identity.some(m => m.content.includes('curiosity'))).toBe(true);
    expect(briefing.recent.some(m => m.content.includes('sqlite'))).toBe(true);
    audrey.close();
  });

  it('matches the unresolved tag by exact JSON array membership', async () => {
    const tmpDir = join(tmpdir(), `audrey-greeting-unresolved-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    const exactId = await audrey.encode({
      content: 'Finish the Guard SQL lookup',
      source: 'direct-observation',
      tags: ['unresolved'],
      salience: 0.9,
    });
    await audrey.encode({
      content: 'Resolved release retrospective',
      source: 'direct-observation',
      tags: ['not-unresolved-anymore'],
      salience: 0.9,
    });

    const briefing = await audrey.greeting();

    expect(briefing.unresolved.map(memory => memory.id)).toEqual([exactId]);
    audrey.close();
  });

  it('computes mood from recent affect-tagged memories', async () => {
    const tmpDir = join(tmpdir(), `audrey-greeting-mood-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await audrey.encode({
      content: 'good session',
      source: 'direct-observation',
      affect: { valence: 0.8, arousal: 0.5, label: 'happy' },
    });
    await audrey.encode({
      content: 'productive work',
      source: 'direct-observation',
      affect: { valence: 0.6, arousal: 0.4, label: 'satisfied' },
    });

    const briefing = await audrey.greeting();
    expect(briefing.mood.valence).toBeGreaterThan(0);
    expect(briefing.mood.samples).toBe(2);
    audrey.close();
  });

  it('includes semantic recall when context is provided', async () => {
    const tmpDir = join(tmpdir(), `audrey-greeting-ctx-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    await audrey.encode({
      content: 'TypeScript is preferred',
      source: 'told-by-user',
      salience: 0.7,
    });

    const briefing = await audrey.greeting({ context: 'TypeScript project' });
    expect(briefing.contextual).toBeInstanceOf(Array);
    audrey.close();
  });

  it('works with empty database', async () => {
    const tmpDir = join(tmpdir(), `audrey-greeting-empty-${Date.now()}`);
    const audrey = new Audrey({
      dataDir: tmpDir,
      agent: 'test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    const briefing = await audrey.greeting();
    expect(briefing.recent).toEqual([]);
    expect(briefing.principles).toEqual([]);
    expect(briefing.mood).toEqual({ valence: 0, arousal: 0, samples: 0 });
    expect(briefing.identity).toEqual([]);
    audrey.close();
  });
});

describe('SDK surface', () => {
  it('exports the production SDK entry points from src/index.js', () => {
    expect(AudreySDK.Audrey).toBe(Audrey);
    expect(typeof AudreySDK.createEmbeddingProvider).toBe('function');
    expect(typeof AudreySDK.MockEmbeddingProvider).toBe('function');
    expect(typeof AudreySDK.LocalEmbeddingProvider).toBe('function');
    expect(typeof AudreySDK.OpenAIEmbeddingProvider).toBe('function');
    expect(typeof AudreySDK.GeminiEmbeddingProvider).toBe('function');
    expect(typeof AudreySDK.createLLMProvider).toBe('function');
    expect(typeof AudreySDK.createDatabase).toBe('function');
    expect(typeof AudreySDK.closeDatabase).toBe('function');
    expect(typeof AudreySDK.readStoredDimensions).toBe('function');
    expect(typeof AudreySDK.reembedAll).toBe('function');
  });
});

describe('export/import roundtrip', () => {
  it('preserves a populated memory store across export and import', async () => {
    const sourceDir = join(tmpdir(), `audrey-export-src-${Date.now()}`);
    const destDir = join(tmpdir(), `audrey-export-dest-${Date.now()}`);
    const source = new Audrey({
      dataDir: sourceDir,
      agent: 'source',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    const dest = new Audrey({
      dataDir: destDir,
      agent: 'dest',
      embedding: { provider: 'mock', dimensions: 8 },
    });

    try {
      await seedConsolidationCluster(source, 'semantic cluster');
      await seedConsolidationCluster(source, 'procedural cluster');

      const consolidation = await source.consolidate({
        minClusterSize: 3,
        similarityThreshold: 0.99,
        extractPrinciple: cluster =>
          cluster[0].content === 'procedural cluster'
            ? { content: 'Retry with exponential backoff', type: 'procedural', conditions: ['429'] }
            : { content: 'Semantic principle extracted from repetition', type: 'semantic' },
      });

      const episode = source.db
        .prepare('SELECT id FROM episodes ORDER BY created_at LIMIT 1')
        .get();
      const semantic = source.db.prepare('SELECT id FROM semantics LIMIT 1').get();
      const procedure = source.db.prepare('SELECT id FROM procedures LIMIT 1').get();
      const now = new Date().toISOString();

      source.db
        .prepare(
          `
        INSERT INTO causal_links (id, cause_id, effect_id, link_type, mechanism, confidence, evidence_count, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .run('cl-1', episode.id, procedure.id, 'causal', 'rate limit triggers retry', 0.8, 1, now);

      source.db
        .prepare(
          `
        INSERT INTO contradictions (id, claim_a_id, claim_a_type, claim_b_id, claim_b_type, state, resolution, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .run('con-1', semantic.id, 'semantic', episode.id, 'episodic', 'open', null, now);

      source.db
        .prepare(
          `
        UPDATE consolidation_runs
        SET confidence_deltas = ?, consolidation_prompt_hash = ?
        WHERE id = ?
      `,
        )
        .run(
          JSON.stringify({ semantic: 0.2, procedural: 0.1 }),
          'prompt-hash',
          consolidation.runId,
        );

      const snapshot = source.export();
      await dest.import(snapshot);

      expect(dest.introspect()).toMatchObject({
        episodic: 6,
        semantic: 1,
        procedural: 1,
        causalLinks: 1,
      });

      const importedSnapshot = dest.export();
      expect(normalizeSnapshot(importedSnapshot)).toEqual(normalizeSnapshot(snapshot));
    } finally {
      source.close();
      dest.close();
      if (existsSync(sourceDir)) rmSync(sourceDir, { recursive: true });
      if (existsSync(destDir)) rmSync(destDir, { recursive: true });
    }
  });
});

describe('Audrey closed-loop feedback (memory_validate)', () => {
  let brain;
  const TEST_DIR = './test-validate';

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: TEST_DIR,
      agent: 'validate-test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('returns null when validating an unknown id', () => {
    const result = brain.validate({ id: 'not-a-real-id', outcome: 'helpful' });
    expect(result).toBeNull();
  });

  it("'helpful' bumps an episodic memory's salience and usage_count", async () => {
    const id = await brain.encode({
      content: 'Stripe rate limit observation',
      source: 'direct-observation',
      salience: 0.5,
    });

    const result = brain.validate({ id, outcome: 'helpful' });
    expect(result).not.toBeNull();
    expect(result.id).toBe(id);
    expect(result.type).toBe('episodic');
    expect(result.outcome).toBe('helpful');
    expect(result.salience).toBeGreaterThan(0.5);
    expect(result.usageCount).toBe(1);
  });

  it("'wrong' decreases salience and is clamped at 0", async () => {
    const id = await brain.encode({
      content: 'Test memory',
      source: 'told-by-user',
      salience: 0.05, // start near floor
    });

    const result = brain.validate({ id, outcome: 'wrong' });
    expect(result.salience).toBe(0); // clamped, not negative
    expect(result.usageCount).toBe(1);
  });

  it('repeated helpful calls compound salience, with ceiling at 1.0', async () => {
    const id = await brain.encode({
      content: 'Repeatedly validated memory',
      source: 'direct-observation',
      salience: 0.9,
    });

    let last = null;
    for (let i = 0; i < 10; i++) {
      last = brain.validate({ id, outcome: 'helpful' });
    }
    expect(last.salience).toBe(1.0); // clamped at ceiling
    expect(last.usageCount).toBe(10);
  });

  it('emits a "validate" event with the result', async () => {
    const id = await brain.encode({
      content: 'Event-emitting memory',
      source: 'direct-observation',
    });
    const events = [];
    brain.on('validate', evt => events.push(evt));

    const result = brain.validate({ id, outcome: 'used' });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(result);
  });

  it("'used' is a smaller delta than 'helpful'", async () => {
    const idA = await brain.encode({
      content: 'memory A',
      source: 'direct-observation',
      salience: 0.5,
    });
    const idB = await brain.encode({
      content: 'memory B',
      source: 'direct-observation',
      salience: 0.5,
    });

    const usedResult = brain.validate({ id: idA, outcome: 'used' });
    const helpfulResult = brain.validate({ id: idB, outcome: 'helpful' });

    expect(helpfulResult.salience).toBeGreaterThan(usedResult.salience);
  });
});

describe('Audrey impact report', () => {
  let brain;
  const TEST_DIR = './test-impact';

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: TEST_DIR,
      agent: 'impact-test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('reports zero counts on a fresh store', () => {
    const report = brain.impact();
    expect(report.totals).toEqual({ episodic: 0, semantic: 0, procedural: 0 });
    expect(report.validatedTotal).toBe(0);
    expect(report.validatedInWindow).toBe(0);
    expect(report.topUsed).toEqual([]);
  });

  it('counts validated memories and surfaces the top usage_count rows', async () => {
    const ids = await Promise.all([
      brain.encode({ content: 'memory one', source: 'direct-observation' }),
      brain.encode({ content: 'memory two', source: 'direct-observation' }),
      brain.encode({ content: 'memory three', source: 'direct-observation' }),
    ]);
    for (let i = 0; i < 3; i++) brain.validate({ id: ids[0], outcome: 'helpful' });
    brain.validate({ id: ids[1], outcome: 'used' });

    const report = brain.impact();
    expect(report.totals.episodic).toBe(3);
    expect(report.validatedTotal).toBe(2);
    expect(report.validatedInWindow).toBe(2);
    expect(report.topUsed[0].id).toBe(ids[0]);
    expect(report.topUsed[0].usage_count).toBe(3);
  });

  it('weakest list surfaces low-salience memories first', async () => {
    const lowId = await brain.encode({
      content: 'low salience',
      source: 'direct-observation',
      salience: 0.1,
    });
    await brain.encode({ content: 'high salience', source: 'direct-observation', salience: 0.9 });
    const report = brain.impact();
    expect(report.weakest[0].id).toBe(lowId);
    expect(report.weakest[0].salience).toBeCloseTo(0.1, 5);
  });

  it('keeps report content agent-scoped unless shared scope is explicit', async () => {
    const other = new Audrey({
      dataDir: TEST_DIR,
      agent: 'other-impact-agent',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    try {
      await brain.encode({ content: 'alpha impact memory', source: 'direct-observation' });
      await other.encode({ content: 'beta impact memory', source: 'direct-observation' });

      const scoped = brain.impact();
      expect(scoped.totals.episodic).toBe(1);
      expect(scoped.weakest.map(row => row.content)).not.toContain('beta impact memory');

      const shared = brain.impact({ scope: 'shared' });
      expect(shared.totals.episodic).toBe(2);
    } finally {
      other.close();
    }
  });
});

describe('Audrey impact outcome breakdown', () => {
  let brain;
  const TEST_DIR = './test-impact-audit';

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    brain = new Audrey({
      dataDir: TEST_DIR,
      agent: 'impact-audit-test',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(() => {
    brain.close();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  });

  it('outcome breakdown counts helpful/wrong/used events from the audit trail', async () => {
    const id1 = await brain.encode({ content: 'one', source: 'direct-observation' });
    const id2 = await brain.encode({ content: 'two', source: 'direct-observation' });
    brain.validate({ id: id1, outcome: 'helpful' });
    brain.validate({ id: id1, outcome: 'helpful' });
    brain.validate({ id: id2, outcome: 'wrong' });
    brain.validate({ id: id2, outcome: 'used' });

    const report = brain.impact();
    expect(report.outcomeBreakdownInWindow).toEqual({ helpful: 2, wrong: 1, used: 1 });
  });

  it('outcome breakdown respects the time window', async () => {
    const id = await brain.encode({ content: 'test', source: 'direct-observation' });
    brain.validate({ id, outcome: 'helpful' });

    const recent = brain.impact({ windowDays: 7 });
    expect(recent.outcomeBreakdownInWindow.helpful).toBe(1);

    // Negative window puts the cutoff in the future — nothing is in-range.
    const future = brain.impact({ windowDays: -1 });
    expect(future.outcomeBreakdownInWindow.helpful).toBe(0);
  });
});
