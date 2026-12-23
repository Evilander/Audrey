import Database from './sqlite.js';
import type {
  EmbeddingProvider,
  ForgetResult,
  MemoryDeletion,
  MemoryType,
  PurgeResult,
} from './types.js';
import { assertEmbedding, MockEmbeddingProvider } from './embedding.js';
import { requestLogTruncation, truncateRequestedLog } from './db.js';
import {
  clearEventText,
  holdsPassage,
  quotesMemory,
  repeatsExcerpt,
  type DeletedMemory,
} from './event-text.js';
import { generateId } from './ulid.js';
import { requireAgent, safeJsonParse } from './utils.js';
import { deleteFTSEpisode, deleteFTSSemantic, deleteFTSProcedure } from './fts.js';
import { commandFromFailureRecord, profileShellCommand } from './shell-command.js';

interface IdRow {
  id: string;
}

interface ContentRow extends IdRow {
  content: string;
}

interface DerivedRow extends ContentRow {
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
const DEAD_ROW: Record<MemoryTable, string> = {
  episodes: 'superseded_by IS NOT NULL',
  semantics: "state IN ('superseded', 'dormant', 'rolled_back')",
  procedures: "state IN ('superseded', 'dormant', 'rolled_back')",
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
 * Writes the log entry for one deleted memory: what kind of deletion it was,
 * which memory, when, and the memory whose deletion caused it. The deleted
 * text is never part of it. Kept in its own table because memory_events rows
 * expire, and an answer to "was this deleted?" must not.
 */
function recordDeletion(
  db: Database,
  table: MemoryTable,
  id: string,
  kind: MemoryDeletion['kind'],
  { causeId = null, eventsCleared = 0 }: { causeId?: string | null; eventsCleared?: number } = {},
): void {
  db.prepare(
    `INSERT INTO memory_deletions
       (id, memory_id, memory_type, agent, kind, cause_id, events_cleared, deleted_at)
     SELECT ?, id, ?, COALESCE(agent, 'default'), ?, ?, ?, ? FROM ${table} WHERE id = ?`,
  ).run(
    generateId(),
    MEMORY_TYPES[table],
    kind,
    causeId,
    eventsCleared,
    new Date().toISOString(),
    id,
  );
}

export function deletionLog(
  db: Database,
  { memoryId, agent, limit = 100 }: { memoryId?: string; agent?: string; limit?: number } = {},
): MemoryDeletion[] {
  const conditions: string[] = [];
  const params: string[] = [];
  if (memoryId !== undefined) {
    conditions.push('memory_id = ?');
    params.push(memoryId);
  }
  if (agent !== undefined) {
    conditions.push('agent = ?');
    params.push(requireAgent(agent));
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM memory_deletions ${where} ORDER BY deleted_at DESC, id DESC LIMIT ?`)
    .all(...params, Math.max(1, Math.min(limit, 1000))) as MemoryDeletion[];
}

function loadDeletedMemory(db: Database, table: MemoryTable, id: string): DeletedMemory {
  const columns =
    table === 'episodes'
      ? 'id, content, context, causal_trigger, causal_consequence'
      : 'id, content, 1 AS derived';
  return db.prepare(`SELECT ${columns} FROM ${table} WHERE id = ?`).get(id) as DeletedMemory;
}

function derivedRows(
  db: Database,
  table: 'semantics' | 'procedures',
  episodeId: string,
): DerivedRow[] {
  return db
    .prepare(
      `
      SELECT id, content, evidence_episode_ids FROM ${table}
      WHERE json_valid(evidence_episode_ids)
        AND EXISTS (
          SELECT 1 FROM json_each(${table}.evidence_episode_ids) je WHERE je.value = ?
        )
    `,
    )
    .all(episodeId) as DerivedRow[];
}

function otherEvidence(row: DerivedRow, episodeId: string): string[] {
  const ids = safeJsonParse<unknown>(row.evidence_episode_ids, []);
  return Array.isArray(ids)
    ? ids.filter((id): id is string => typeof id === 'string' && id !== episodeId)
    : [];
}

/**
 * SQLite and FTS5 leave deleted content on their pages until something else
 * overwrites it. Zero it while a purge runs, then empty the write-ahead log,
 * as the purge asked in its own transaction.
 */
function overwritingDeleted<T>(db: Database, run: () => T): T {
  const previous = Number(db.pragma('secure_delete', { simple: true }));
  let result: T;
  db.pragma('secure_delete = ON');
  try {
    result = run();
  } finally {
    db.pragma(`secure_delete = ${previous === 2 ? 'FAST' : previous}`);
  }
  // Inside a caller's transaction the log cannot be emptied yet.
  if (!db.inTransaction) {
    try {
      truncateRequestedLog(db);
    } catch {
      // The purge is done, and the request stays for the next open.
    }
  }
  return result;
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
function purgeEpisode(
  db: Database,
  episodeId: string,
  eventsCleared: number,
): { semantics: number; procedures: number } {
  const survivors = new Set<string>();
  const counts = { semantics: 0, procedures: 0 };
  for (const table of ['semantics', 'procedures'] as const) {
    for (const row of derivedRows(db, table, episodeId)) {
      for (const id of otherEvidence(row, episodeId)) survivors.add(id);
      recordDeletion(db, table, row.id, 'purge', { causeId: episodeId });
      purgeRow(db, table, row.id);
      counts[table]++;
    }
  }
  recordDeletion(db, 'episodes', episodeId, 'purge', { eventsCleared });
  purgeRow(db, 'episodes', episodeId);
  requeueEvidence(db, survivors);
  return counts;
}

/**
 * Forgetting an episode keeps the row but must stop its text being shown. A
 * derived row that repeats any of it, or that has no other live evidence, is
 * that text under another id, so it is retired the same way. A principle in
 * its own words, or in words the other episodes also use, stays.
 */
function retireDerivedText(db: Database, episode: DeletedMemory): void {
  const survivors = new Set<string>();
  const live = db.prepare(
    'SELECT id, content FROM episodes WHERE id = ? AND superseded_by IS NULL',
  );
  for (const table of ['semantics', 'procedures'] as const) {
    for (const row of derivedRows(db, table, episode.id)) {
      const others = otherEvidence(row, episode.id).flatMap(id => live.all(id) as ContentRow[]);
      const kept = others.map(other => other.content);
      if (
        others.length > 0 &&
        !quotesMemory(row.content, episode) &&
        !repeatsExcerpt(row.content, episode, kept)
      ) {
        continue;
      }
      const retired = db
        .prepare(
          `UPDATE ${table} SET state = 'superseded'
           WHERE id = ? AND state NOT IN ('superseded', 'rolled_back')`,
        )
        .run(row.id).changes;
      if (!retired) continue;
      recordDeletion(db, table, row.id, 'forget', { causeId: episode.id });
      removeFromIndexes(db, table, row.id);
      for (const { id } of others) survivors.add(id);
    }
  }
  requeueEvidence(db, survivors);
}

const MAX_HOLDERS = 20;

/** Live memories that repeat a deleted one, which deleting it did not touch. */
function otherHolders(db: Database, memory: DeletedMemory): string[] {
  return MEMORY_TABLES.flatMap(
    table =>
      db
        .prepare(`SELECT id, content FROM ${table} WHERE NOT (${DEAD_ROW[table]})`)
        .all() as ContentRow[],
  )
    .filter(row => quotesMemory(row.content, memory))
    .slice(0, MAX_HOLDERS)
    .map(row => row.id);
}

function requeueEvidence(db: Database, survivors: Set<string>): void {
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
    const memory = loadDeletedMemory(db, table, id);
    // A failure memory is a copy of its event's error text. Guard and the
    // session packets read the event too, so both have to go together.
    const cleared =
      clearEventText(db, [memory, ...(purge ? derivedText(db, table, id) : [])], {
        errorsOnly: !purge,
      }).get(id) ?? 0;
    const result: ForgetResult = { id, type, purged: purge };
    if (purge) requestLogTruncation(db);
    if (purge && table === 'episodes') {
      const cascaded = purgeEpisode(db, id, cleared);
      result.cascadedSemantics = cascaded.semantics;
      result.cascadedProcedures = cascaded.procedures;
    } else {
      recordDeletion(db, table, id, purge ? 'purge' : 'forget', { eventsCleared: cleared });
      if (purge) {
        purgeRow(db, table, id);
      } else {
        // Soft forget keeps the source row; its text is only stored, not shown.
        const change =
          table === 'episodes' ? "superseded_by = 'forgotten'" : "state = 'superseded'";
        db.prepare(`UPDATE ${table} SET ${change} WHERE id = ?`).run(id);
        removeFromIndexes(db, table, id);
        if (table === 'episodes') retireDerivedText(db, memory);
      }
    }
    const alsoHeldBy = otherHolders(db, memory);
    if (alsoHeldBy.length > 0) result.alsoHeldBy = alsoHeldBy;
    return result;
  });

  return purge ? overwritingDeleted(db, performForget.immediate) : performForget.immediate();
}

/** The derived rows a purge of this episode takes with it. */
function derivedText(db: Database, table: MemoryTable, id: string): DeletedMemory[] {
  if (table !== 'episodes') return [];
  return (['semantics', 'procedures'] as const).flatMap(derived =>
    derivedRows(db, derived, id).map(row => ({ id: row.id, content: row.content, derived: true })),
  );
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

function deadRows(db: Database, table: MemoryTable): IdRow[] {
  return db.prepare(`SELECT id FROM ${table} WHERE ${DEAD_ROW[table]}`).all() as IdRow[];
}

/**
 * Whether a memory that is staying states a passage too. A correction usually
 * repeats most of what it replaced, and that part is still true.
 */
function statedByLiveMemory(db: Database, going: Map<string, unknown>): (text: string) => boolean {
  const holders = MEMORY_TABLES.map(table =>
    db.prepare(
      `SELECT id, content FROM ${table} WHERE NOT (${DEAD_ROW[table]}) AND instr(content, ?) > 0`,
    ),
  );
  const answers = new Map<string, boolean>();
  return text => {
    const known = answers.get(text);
    if (known !== undefined) return known;
    const stated = holders.some(holder =>
      (holder.all(text) as ContentRow[]).some(
        row => !going.has(row.id) && holdsPassage(row.content, text),
      ),
    );
    answers.set(text, stated);
    return stated;
  };
}

// Bounds the memory one pass over the event log needs for its search index,
// which has an entry for every character. Notes run from ten to 50,000 of them.
const EVENT_TEXT_BATCH = 200;
const EVENT_TEXT_BATCH_CHARS = 500_000;

function* eventTextBatches(memories: Iterable<DeletedMemory>): Generator<DeletedMemory[]> {
  let batch: DeletedMemory[] = [];
  let chars = 0;
  for (const memory of memories) {
    const full = batch.length >= EVENT_TEXT_BATCH;
    if (batch.length > 0 && (full || chars + memory.content.length > EVENT_TEXT_BATCH_CHARS)) {
      yield batch;
      batch = [];
      chars = 0;
    }
    batch.push(memory);
    chars += memory.content.length;
  }
  if (batch.length > 0) yield batch;
}

function clearDeadEventText(db: Database): Map<string, number> {
  const memories = new Map<string, DeletedMemory>();
  for (const table of MEMORY_TABLES) {
    for (const { id } of deadRows(db, table)) {
      memories.set(id, loadDeletedMemory(db, table, id));
      for (const row of derivedText(db, table, id)) memories.set(row.id, row);
    }
  }
  const cleared = new Map([...memories.keys()].map(id => [id, 0]));
  const statedElsewhere = statedByLiveMemory(db, memories);
  for (const batch of eventTextBatches(memories.values())) {
    for (const [id, count] of clearEventText(db, batch, { statedElsewhere })) {
      cleared.set(id, count);
    }
  }
  return cleared;
}

export function purgeMemories(db: Database): PurgeResult {
  const performPurge = db.transaction((cleared: Map<string, number>) => {
    requestLogTruncation(db);
    // Select dead rows under the same lock as deletion. Episode cascades
    // run first, so derived rows are counted exactly once. A row that died
    // after the event pass still has text there, so it waits for the next purge.
    const ready = (table: MemoryTable) => deadRows(db, table).filter(({ id }) => cleared.has(id));
    const counts = { episodes: 0, semantics: 0, procedures: 0 };
    for (const { id } of ready('episodes')) {
      const cascaded = purgeEpisode(db, id, cleared.get(id) ?? 0);
      counts.episodes++;
      counts.semantics += cascaded.semantics;
      counts.procedures += cascaded.procedures;
    }
    for (const table of ['semantics', 'procedures'] as const) {
      for (const { id } of ready(table)) {
        recordDeletion(db, table, id, 'purge', { eventsCleared: cleared.get(id) ?? 0 });
        purgeRow(db, table, id);
        counts[table]++;
      }
    }
    return counts;
  });
  // Dead rows are already hidden, so their event text can go first. Stopping
  // partway leaves the rows for the next purge to find.
  return overwritingDeleted(db, () => performPurge.immediate(clearDeadEventText(db)));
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
  const performForget = db.transaction(() => {
    const id = buffer
      ? nearestMatch(db, buffer, minSimilarity, owner)
      : literalMatch(db, query, minSimilarity, owner);
    return id ? forgetMemory(db, id, { purge }) : null;
  });
  return purge ? overwritingDeleted(db, performForget.immediate) : performForget.immediate();
}
