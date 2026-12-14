import Database from './sqlite.js';
import type { EmbeddingProvider, ForgetResult, MemoryType, PurgeResult } from './types.js';
import { assertEmbedding, MockEmbeddingProvider } from './embedding.js';
import { requireAgent, safeJsonParse } from './utils.js';
import { deleteFTSEpisode, deleteFTSSemantic, deleteFTSProcedure } from './fts.js';
import { commandFromFailureRecord, profileShellCommand } from './shell-command.js';

interface IdRow {
  id: string;
}

interface DerivedRow {
  id: string;
  evidence_episode_ids: string | null;
}

interface SimilarityRow {
  id: string;
  similarity: number;
}

const MEMORY_TABLES = ['episodes', 'semantics', 'procedures'] as const;
type MemoryTable = (typeof MEMORY_TABLES)[number];
const MEMORY_TYPES: Record<MemoryTable, MemoryType> = {
  episodes: 'episodic',
  semantics: 'semantic',
  procedures: 'procedural',
};
const REMOVE_TEXT = {
  episodes: deleteFTSEpisode,
  semantics: deleteFTSSemantic,
  procedures: deleteFTSProcedure,
};

function removeFromIndexes(db: Database, table: MemoryTable, id: string): void {
  db.prepare(`DELETE FROM vec_${table} WHERE id = ?`).run(id);
  REMOVE_TEXT[table](db, id);
}

function purgeRow(db: Database, table: MemoryTable, id: string): void {
  removeFromIndexes(db, table, id);
  if (table === 'episodes') {
    db.prepare('UPDATE episodes SET supersedes = NULL WHERE supersedes = ?').run(id);
  }
  db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  deleteRelatedRecords(db, id);
}

function deleteRelatedRecords(db: Database, memoryId: string): void {
  db.prepare('DELETE FROM memory_anchors WHERE memory_id = ?').run(memoryId);
  db.prepare('DELETE FROM causal_links WHERE cause_id = ? OR effect_id = ?').run(
    memoryId,
    memoryId,
  );
  db.prepare(
    'DELETE FROM contradictions WHERE claim_a_id = ? OR claim_b_id = ? OR reopen_evidence_id = ?',
  ).run(memoryId, memoryId, memoryId);
}

/**
 * Purge an episode and every semantic/procedural row derived from it. The
 * derived content was extracted from a cluster that included the purged
 * episode, so it can restate what the episode said — deleting the episode
 * alone would leave that text recallable forever. Surviving evidence
 * episodes are marked consolidated = 0 (and their vec rows refreshed) so
 * the next consolidation pass can re-derive a principle without the purged
 * content.
 */
function purgeEpisode(db: Database, episodeId: string): { semantics: number; procedures: number } {
  const findDerived = (table: 'semantics' | 'procedures'): DerivedRow[] =>
    db
      .prepare(
        `
      SELECT id, evidence_episode_ids FROM ${table}
      WHERE json_valid(evidence_episode_ids)
        AND EXISTS (
          SELECT 1 FROM json_each(${table}.evidence_episode_ids) je WHERE je.value = ?
        )
    `,
      )
      .all(episodeId) as DerivedRow[];

  const survivors = new Set<string>();
  const counts = { semantics: 0, procedures: 0 };
  for (const table of ['semantics', 'procedures'] as const) {
    for (const row of findDerived(table)) {
      const ids = safeJsonParse<unknown>(row.evidence_episode_ids, []);
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === 'string' && id !== episodeId) survivors.add(id);
        }
      }
      purgeRow(db, table, row.id);
      counts[table]++;
    }
  }
  purgeRow(db, 'episodes', episodeId);

  if (survivors.size > 0) {
    const ids = [...survivors];
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(
      `UPDATE episodes SET consolidated = 0 WHERE id IN (${placeholders}) AND superseded_by IS NULL`,
    ).run(...ids);
    // clusterViaKNN filters on the vec aux column, so refresh it to match.
    // Forgotten survivors stay out: resurrecting their vec rows would make
    // them recallable again.
    db.prepare(`DELETE FROM vec_episodes WHERE id IN (${placeholders})`).run(...ids);
    db.prepare(
      `
      INSERT INTO vec_episodes(id, agent, embedding, source, consolidated)
      SELECT id, agent, embedding, source, consolidated
      FROM episodes
      WHERE id IN (${placeholders}) AND embedding IS NOT NULL AND superseded_by IS NULL
    `,
    ).run(...ids);
  }

  return counts;
}

export function forgetMemory(
  db: Database,
  id: string,
  { purge = false }: { purge?: boolean } = {},
): ForgetResult {
  if (typeof id !== 'string' || !id.trim()) throw new Error('id must be a non-empty string');
  if (typeof purge !== 'boolean') throw new Error('purge must be a boolean');
  const performForget = db.transaction((): ForgetResult => {
    // Older snapshots could reuse an id across types. Reject ambiguous ids
    // before touching any data, including for a nearest-neighbor match.
    const matches = MEMORY_TABLES.filter(table =>
      db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id),
    );
    const [table] = matches;
    if (!table) throw new Error(`Memory not found: ${id}`);
    if (matches.length !== 1) throw new Error(`Ambiguous memory id: ${id}`);
    const type = MEMORY_TYPES[table];
    if (purge && table === 'episodes') {
      const cascaded = purgeEpisode(db, id);
      return {
        id,
        type,
        purged: true,
        cascadedSemantics: cascaded.semantics,
        cascadedProcedures: cascaded.procedures,
      };
    }
    if (purge) {
      purgeRow(db, table, id);
    } else {
      // Soft forget leaves the source row and its derived memories intact.
      const change = table === 'episodes' ? "superseded_by = 'forgotten'" : "state = 'superseded'";
      db.prepare(`UPDATE ${table} SET ${change} WHERE id = ?`).run(id);
      removeFromIndexes(db, table, id);
    }
    return { id, type, purged: purge };
  });

  return performForget.immediate();
}

export const READ_ONLY_PROBE_RETIREMENT_KEY = 'read_only_probe_failures_retired_at';
export const READ_ONLY_PROBE_RETIREMENT_MARKER = 'retired:read-only-probe';

/**
 * One-time cleanup for stores written before Autopilot stopped recording
 * read-only probes as failures. Every "Bash failed" episode whose command
 * classifies as read-only is soft-retired the way forgetMemory({purge:
 * false}) would: the row survives as superseded so nothing derived from it
 * dangles, and it leaves the vector index so recall never sees it again.
 * `audrey purge` removes the rows for good later, on the user's say-so.
 *
 * The stored command text had its newlines collapsed, so the classifier
 * runs in flattened mode: a side-effecting verb hiding in an argument
 * position keeps the row. Losing a genuine lesson is worse than keeping
 * a stale probe, so every doubt resolves toward keeping.
 */
export function retireReadOnlyProbeFailures(db: Database): number {
  const done = db
    .prepare('SELECT value FROM audrey_config WHERE key = ?')
    .get(READ_ONLY_PROBE_RETIREMENT_KEY);
  if (done) return 0;
  const rows = db
    .prepare(
      `SELECT id, content FROM episodes
       WHERE source = 'tool-result'
         AND superseded_by IS NULL
         AND tags LIKE '%"tool-failure"%'
         AND content LIKE 'Tool failure: Bash failed while attempting: %'`,
    )
    .all() as Array<{ id: string; content: string }>;
  const retire = db.prepare('UPDATE episodes SET superseded_by = ? WHERE id = ?');
  const dropVector = db.prepare('DELETE FROM vec_episodes WHERE id = ?');
  const markDone = db.prepare(
    `INSERT INTO audrey_config (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  return db.transaction(() => {
    let retired = 0;
    for (const row of rows) {
      const command = commandFromFailureRecord(row.content);
      if (command === undefined) continue;
      if (!profileShellCommand(command, { flattened: true }).readOnly) continue;
      retire.run(READ_ONLY_PROBE_RETIREMENT_MARKER, row.id);
      dropVector.run(row.id);
      retired++;
    }
    markDone.run(READ_ONLY_PROBE_RETIREMENT_KEY, new Date().toISOString());
    return retired;
  })();
}

export function purgeMemories(db: Database): PurgeResult {
  // Select dead rows under the same lock as deletion. Episode cascades
  // run first, so derived rows are counted exactly once.
  return db
    .transaction(() => {
      const counts = { episodes: 0, semantics: 0, procedures: 0 };
      const dead = db
        .prepare('SELECT id FROM episodes WHERE superseded_by IS NOT NULL')
        .all() as IdRow[];
      for (const { id } of dead) {
        const cascaded = purgeEpisode(db, id);
        counts.episodes++;
        counts.semantics += cascaded.semantics;
        counts.procedures += cascaded.procedures;
      }
      for (const table of ['semantics', 'procedures'] as const) {
        const rows = db
          .prepare(
            `SELECT id FROM ${table} WHERE state IN ('superseded', 'dormant', 'rolled_back')`,
          )
          .all() as IdRow[];
        for (const { id } of rows) {
          purgeRow(db, table, id);
          counts[table]++;
        }
      }
      return counts;
    })
    .immediate();
}

function eligibleRows(table: MemoryTable, owner?: string): string {
  const live =
    table === 'episodes' ? 'superseded_by IS NULL' : "state IN ('active', 'context_dependent')";
  return owner ? `${live} AND agent = ?` : live;
}

// Mock embeddings hash the entire input. Cosine distance between two hashes
// is unrelated to meaning and cannot justify deleting a row. Require a unique
// literal match with the requested fraction of the stored text covered.
function literalMatch(db: Database, query: string, minimum: number, owner?: string): string | null {
  let id: string | null = null;
  for (const table of MEMORY_TABLES) {
    const matches = db
      .prepare(
        `
      SELECT id FROM ${table}
      WHERE ${eligibleRows(table, owner)}
        AND instr(lower(content), lower(?)) > 0 AND length(?) >= length(content) * ?
      LIMIT 2
    `,
      )
      .all(...(owner ? [owner] : []), query, query, minimum) as IdRow[];
    for (const match of matches) {
      if (id !== null) return null;
      id = match.id;
    }
  }
  return id;
}

function nearestMatch(db: Database, query: Buffer, minimum: number, owner?: string): string | null {
  const candidates: SimilarityRow[] = [];
  for (const table of MEMORY_TABLES) {
    // Filter by liveness before KNN so a closer retired row cannot hide a
    // match. Two candidates per table suffice to detect a tied best score.
    const rows = db
      .prepare(
        `
      SELECT v.id, (1.0 - v.distance) AS similarity
      FROM vec_${table} v
      WHERE v.embedding MATCH ? AND k = 2
        ${owner ? 'AND v.agent = ?' : ''}
        AND v.id IN (SELECT id FROM ${table} WHERE ${eligibleRows(table, owner)})
    `,
      )
      .all(query, ...(owner ? [owner, owner] : [])) as SimilarityRow[];
    candidates.push(...rows.filter(row => Number.isFinite(row.similarity)));
  }
  candidates.sort((a, b) => b.similarity - a.similarity);
  const [best, next] = candidates;
  if (!best || best.similarity < minimum || best.similarity === next?.similarity) return null;
  return best.id;
}

export async function forgetByQuery(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  query: string,
  {
    minSimilarity = 0.9,
    purge = false,
    agent,
  }: { minSimilarity?: number; purge?: boolean; agent?: string } = {},
): Promise<ForgetResult | null> {
  if (typeof query !== 'string' || !query.trim())
    throw new Error('query must be a non-empty string');
  if (typeof purge !== 'boolean') throw new Error('purge must be a boolean');
  if (!Number.isFinite(minSimilarity) || minSimilarity < 0 || minSimilarity > 1) {
    throw new Error('minSimilarity must be a finite number between 0 and 1');
  }
  const owner = agent === undefined ? undefined : requireAgent(agent);
  let buffer: Buffer | undefined;
  if (!(embeddingProvider instanceof MockEmbeddingProvider)) {
    const vector = await embeddingProvider.embed(query);
    assertEmbedding(vector, embeddingProvider.dimensions);
    buffer = embeddingProvider.vectorToBuffer(vector);
  }
  // Select and forget under the same writer lock.
  return db
    .transaction(() => {
      const id = buffer
        ? nearestMatch(db, buffer, minSimilarity, owner)
        : literalMatch(db, query, minSimilarity, owner);
      return id ? forgetMemory(db, id, { purge }) : null;
    })
    .immediate();
}
