import { existsSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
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
import { EventTextSearch, HolderSearch, MemoryText, type DeletedMemory } from './event-text.js';
import { PROMOTION_LEDGER_PREFIX } from './events.js';
import { generateId } from './ulid.js';
import { requireAgent, safeJsonParse } from './utils.js';
import { commandFromFailureRecord, profileShellCommand } from './shell-command.js';

interface IdRow {
  id: string;
}

interface MemoryRow extends DeletedMemory {
  agent: string;
  /** Not shown by anything, whatever the reason. */
  hidden: number;
  superseded_by?: string | null;
  evidence_episode_ids?: string | null;
}

interface SimilarityRow {
  id: string;
  similarity: number;
}

const MEMORY_TABLES = ['episodes', 'semantics', 'procedures'] as const;
const DERIVED_TABLES = ['semantics', 'procedures'] as const;
type MemoryTable = (typeof MEMORY_TABLES)[number];
type DerivedTable = (typeof DERIVED_TABLES)[number];
const MEMORY_TYPES: Record<MemoryTable, MemoryType> = {
  episodes: 'episodic',
  semantics: 'semantic',
  procedures: 'procedural',
};
const HIDDEN_ROW: Record<MemoryTable, string> = {
  episodes: 'superseded_by IS NOT NULL',
  semantics: "state IN ('superseded', 'rolled_back')",
  procedures: "state IN ('superseded', 'rolled_back')",
};
// A bulk purge also takes dormant rows, which a recall can still ask for.
const DEAD_ROW: Record<MemoryTable, string> = {
  episodes: HIDDEN_ROW.episodes,
  semantics: "state IN ('superseded', 'dormant', 'rolled_back')",
  procedures: "state IN ('superseded', 'dormant', 'rolled_back')",
};
const TEXT_COLUMNS: Record<MemoryTable, string> = {
  episodes: 'content, context, tags, affect, causal_trigger, causal_consequence, superseded_by',
  semantics: 'content, conditions, evidence_episode_ids',
  procedures: 'content, trigger_conditions AS conditions, evidence_episode_ids',
};
const LISTED_IDS = '(SELECT value FROM json_each(?))';
const MAX_NAMED = 20;

function memoryRows(
  db: Database,
  table: MemoryTable,
  where: string,
  ...params: unknown[]
): MemoryRow[] {
  return db
    .prepare(
      `SELECT id, COALESCE(agent, 'default') AS agent, ${HIDDEN_ROW[table]} AS hidden,
         ${TEXT_COLUMNS[table]}
       FROM ${table} WHERE ${where}`,
    )
    .all(...params) as MemoryRow[];
}

function evidenceIds(row: MemoryRow): string[] {
  const ids = safeJsonParse<unknown>(row.evidence_episode_ids, []);
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

// FTS5 cannot look up a row by memory id, so every delete reads the whole
// table. Taking the ids together reads it once.
function removeFromIndexes(db: Database, table: MemoryTable, ids: string[]): void {
  const removeVector = db.prepare(`DELETE FROM vec_${table} WHERE id = ?`);
  for (const id of ids) removeVector.run(id);
  db.prepare(`DELETE FROM fts_${table} WHERE id IN ${LISTED_IDS}`).run(JSON.stringify(ids));
}

function purgeRows(db: Database, table: MemoryTable, ids: string[]): void {
  if (ids.length === 0) return;
  const list = JSON.stringify(ids);
  removeFromIndexes(db, table, ids);
  if (table === 'episodes') {
    db.prepare(`UPDATE episodes SET supersedes = NULL WHERE supersedes IN ${LISTED_IDS}`).run(list);
  }
  db.prepare(`DELETE FROM ${table} WHERE id IN ${LISTED_IDS}`).run(list);
  db.prepare(`DELETE FROM memory_anchors WHERE memory_id IN ${LISTED_IDS}`).run(list);
  db.prepare(
    `DELETE FROM causal_links WHERE cause_id IN ${LISTED_IDS} OR effect_id IN ${LISTED_IDS}`,
  ).run(list, list);
  db.prepare(
    `DELETE FROM contradictions
     WHERE claim_a_id IN ${LISTED_IDS} OR claim_b_id IN ${LISTED_IDS}
       OR reopen_evidence_id IN ${LISTED_IDS}`,
  ).run(list, list, list);
}

/**
 * Hides rows and takes them out of the search indexes, together with what
 * could still show some of their text. The paths they name are printed when a
 * later check finds one gone. A verdict about a hidden memory explains it, and
 * settling the contradiction again would bring the losing side back. A causal
 * link explains how one memory led to another.
 */
function hideRows(db: Database, table: MemoryTable, ids: string[]): void {
  if (ids.length === 0) return;
  const list = JSON.stringify(ids);
  const change = table === 'episodes' ? "superseded_by = 'forgotten'" : "state = 'superseded'";
  db.prepare(`UPDATE ${table} SET ${change} WHERE id IN ${LISTED_IDS}`).run(list);
  removeFromIndexes(db, table, ids);
  db.prepare(`DELETE FROM memory_anchors WHERE memory_id IN ${LISTED_IDS}`).run(list);
  db.prepare(
    `UPDATE contradictions SET resolution = NULL
     WHERE claim_a_id IN ${LISTED_IDS} OR claim_b_id IN ${LISTED_IDS}`,
  ).run(list, list);
  db.prepare(
    `UPDATE causal_links SET mechanism = NULL
     WHERE cause_id IN ${LISTED_IDS} OR effect_id IN ${LISTED_IDS}`,
  ).run(list, list);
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

function derivedRows(db: Database, table: DerivedTable, episodeIds: string[]): MemoryRow[] {
  return memoryRows(
    db,
    table,
    `json_valid(evidence_episode_ids) AND EXISTS (
       SELECT 1 FROM json_each(${table}.evidence_episode_ids) je WHERE je.value IN ${LISTED_IDS}
     )`,
    JSON.stringify(episodeIds),
  );
}

const FILLER_PREFIX = 'free_page_filler:';
const FILLER_PAGES = 1000;

/**
 * Overwrites the free pages of the file. A forget or a merge of the keyword
 * index frees a page with the text still on it, where a later purge of the row
 * does not find it. Rows of zeroes take up every free page and are deleted
 * again. Any left by a purge that stopped in between go as well.
 */
function overwriteFreePages(db: Database): void {
  // An overflow page has the number of the next one in front of its content.
  const room = Number(db.pragma('page_size', { simple: true })) - 4;
  const fill = db.prepare('INSERT INTO audrey_config (key, value) VALUES (?, zeroblob(?))');
  inTurns(db, () => {
    const free = Number(db.pragma('freelist_count', { simple: true }));
    if (free > 0) {
      requestLogTruncation(db);
      fill.run(FILLER_PREFIX + generateId(), Math.min(free, FILLER_PAGES) * room);
    }
    return free > FILLER_PAGES;
  });
  const fillers = db.prepare('SELECT key FROM audrey_config WHERE key GLOB ? LIMIT 2');
  const drop = db.prepare('DELETE FROM audrey_config WHERE key = ?');
  inTurns(db, () => {
    const [filler, another] = fillers.all(`${FILLER_PREFIX}*`) as Array<{ key: string }>;
    if (filler) drop.run(filler.key);
    return another !== undefined;
  });
}

/**
 * SQLite and FTS5 leave deleted content on their pages until something else
 * overwrites it. Zero it while a purge runs, and what earlier writes left on
 * free pages after it. Then empty the write-ahead log, as the purge asked in
 * its own transaction.
 */
function overwritingDeleted<T>(db: Database, run: () => T): T {
  const previous = Number(db.pragma('secure_delete', { simple: true }));
  let result: T;
  db.pragma('secure_delete = ON');
  try {
    result = run();
    try {
      if (result !== null) overwriteFreePages(db);
    } catch {
      // The purge is done, and the next one overwrites what is still there.
    }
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

const EVENTS_PER_TURN = 500;
const ROWS_PER_TURN = 50;
const TURN_GAP_MS = 25;

/**
 * Repeats a short write until it reports that nothing is left. The writer lock
 * is free in between for long enough that a waiting process, which looks again
 * within 25 ms at first, finds it so. Without the gap a Guard hook could wait
 * through all of it and give up.
 */
function inTurns(db: Database, work: () => boolean): void {
  const turn = db.transaction(work);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (turn.immediate()) {
    if (!db.inTransaction) Atomics.wait(sleeper, 0, 0, TURN_GAP_MS);
  }
}

function clearInTurns(db: Database, search: EventTextSearch, purge: boolean): void {
  if (search.found.length === 0) return;
  inTurns(db, () => {
    if (purge) requestLogTruncation(db);
    search.clear(EVENTS_PER_TURN);
    return search.found.length > 0;
  });
}

interface Going {
  id: string;
  text: MemoryText;
  /** The memory whose deletion takes this one; null for the one asked for. */
  causeId: string | null;
}

/** What a forget or purge of one memory takes, worked out before anything changes. */
interface Removal {
  table: MemoryTable;
  row: MemoryRow;
  episodes: Going[];
  keptSources: string[];
  /** Those of them that share a number, a code or a run of words with the memory. */
  similarSources: string[];
  search: EventTextSearch;
}

/**
 * A consolidated memory is written from its source episodes, so they can hold
 * its text as well. One that states the same in the same words goes too: left
 * alone it would show it on the next recall. A year, a port or a turn of phrase
 * in common is not enough to delete a memory the user did not name, and with it
 * everything else built from it. That source stays, and the result names it.
 *
 * A purge also takes hidden episodes that are copies of the text or earlier
 * versions of it. The user has already let go of those.
 */
function planRemoval(db: Database, id: string, purge: boolean): Removal {
  // Older snapshots could reuse an id across types. Reject ambiguous ids
  // before touching any data, including for a nearest-neighbor match.
  const matches = MEMORY_TABLES.flatMap(table =>
    memoryRows(db, table, 'id = ?', id).map(row => ({ table, row })),
  );
  const [match] = matches;
  if (!match) throw new Error(`Memory not found: ${id}`);
  if (matches.length !== 1) throw new Error(`Ambiguous memory id: ${id}`);
  const { table, row } = match;
  const named: Going = { id, text: new MemoryText(row), causeId: null };
  const going = [named];
  const keptSources: string[] = [];
  const similarSources: string[] = [];
  if (table !== 'episodes') {
    const sources = memoryRows(
      db,
      'episodes',
      `id IN ${LISTED_IDS}`,
      JSON.stringify(evidenceIds(row)),
    );
    for (const source of sources) {
      if (source.hidden && !purge) continue;
      const text = new MemoryText(source);
      if (named.text.states(text)) going.push({ id: source.id, text, causeId: id });
      else if (!source.hidden) {
        keptSources.push(source.id);
        if (named.text.resembles(text)) similarSources.push(source.id);
      }
    }
  }
  if (purge) {
    const taken = new Set(going.map(memory => memory.id));
    const hidden = memoryRows(db, 'episodes', `${HIDDEN_ROW.episodes} AND agent = ?`, row.agent)
      .filter(copy => !taken.has(copy.id))
      .map(copy => ({ ...copy, text: new MemoryText(copy) }));
    // Visits what it adds, so a chain of earlier versions goes to its end.
    for (const { id: causeId, text } of going) {
      for (const copy of hidden) {
        if (taken.has(copy.id)) continue;
        const earlier = copy.superseded_by === causeId && text.resembles(copy.text);
        if (!earlier && !text.copiedBy(copy.text)) continue;
        taken.add(copy.id);
        going.push({ id: copy.id, text: copy.text, causeId });
      }
    }
  }
  const episodes = table === 'episodes' ? going : going.slice(1);
  const ids = episodes.map(episode => episode.id);
  const texts = [
    ...going.map(memory => memory.text.memory),
    ...DERIVED_TABLES.flatMap(derived => derivedRows(db, derived, ids))
      .filter(derived => derived.id !== id)
      .map(derived => ({ ...derived, wholeOnly: true })),
  ];
  const search = new EventTextSearch(db, texts, !purge);
  return { table, row, episodes, keptSources, similarSources, search };
}

const isStored = (db: Database, { table, row }: Removal): boolean =>
  memoryRows(db, table, 'id = ?', row.id).length > 0;

/** Whether a plan made before the writer lock was taken still describes the memory. */
function stillStands(db: Database, { table, row }: Removal): boolean {
  const [now] = memoryRows(db, table, 'id = ?', row.id);
  return now?.content === row.content && now.evidence_episode_ids === row.evidence_episode_ids;
}

interface Taken {
  episodes: number;
  semantics: number;
  procedures: number;
  /** Ids of the consolidated memories among them. */
  derived: string[];
}

/**
 * Purges episodes and every semantic/procedural row derived from them. The
 * derived content was extracted from a cluster that included a purged
 * episode, so it can restate what the episode said — deleting the episode
 * alone would leave that text recallable forever. Surviving evidence
 * episodes are marked consolidated = 0 (and their vec rows refreshed) so
 * the next consolidation pass can re-derive a principle without the purged
 * content.
 */
function purgeEpisodes(
  db: Database,
  episodes: Pick<Going, 'id' | 'causeId'>[],
  taken: Taken,
  search: Pick<EventTextSearch, 'cleared' | 'covers'>,
  named?: string,
): void {
  const ids = new Set(episodes.map(episode => episode.id));
  const survivors = new Set<string>();
  const late: DeletedMemory[] = [];
  for (const table of DERIVED_TABLES) {
    const rows = derivedRows(db, table, [...ids]).filter(row => row.id !== named);
    for (const row of rows) {
      const evidence = evidenceIds(row);
      for (const id of evidence) if (!ids.has(id)) survivors.add(id);
      // Consolidated after the event log was read.
      if (!search.covers(row)) late.push({ ...row, wholeOnly: true });
      recordDeletion(db, table, row.id, 'purge', { causeId: evidence.find(id => ids.has(id)) });
      taken.derived.push(row.id);
    }
    purgeRows(
      db,
      table,
      rows.map(row => row.id),
    );
    taken[table] += rows.length;
  }
  for (const { id, causeId } of episodes) {
    recordDeletion(db, 'episodes', id, 'purge', {
      causeId,
      eventsCleared: search.cleared.get(id),
    });
  }
  purgeRows(db, 'episodes', [...ids]);
  taken.episodes += episodes.length;
  requeueEvidence(db, survivors);
  if (late.length > 0) {
    const lateSearch = new EventTextSearch(db, late);
    lateSearch.find();
    lateSearch.clear();
  }
}

/**
 * Forgetting an episode keeps the row but must stop its text being shown. Any
 * derived row it is evidence of may say the same, and no comparison finds every
 * way to put it: "PIN 209" can come back as "the gate opens with 209". So every
 * one is hidden, as a purge deletes them, and the evidence that is left is
 * consolidated anew.
 */
function hideEpisodes(
  db: Database,
  episodes: Going[],
  taken: Taken,
  search: EventTextSearch,
  named: string,
): void {
  for (const { id, causeId } of episodes) {
    recordDeletion(db, 'episodes', id, 'forget', {
      causeId,
      eventsCleared: search.cleared.get(id),
    });
  }
  const forgotten = new Set(episodes.map(episode => episode.id));
  hideRows(db, 'episodes', [...forgotten]);
  taken.episodes += episodes.length;
  const live = db.prepare('SELECT 1 FROM episodes WHERE id = ? AND superseded_by IS NULL');
  const survivors = new Set<string>();
  for (const table of DERIVED_TABLES) {
    const retired: string[] = [];
    for (const row of derivedRows(db, table, [...forgotten])) {
      if (row.hidden || row.id === named) continue;
      const evidence = evidenceIds(row);
      for (const id of evidence) if (!forgotten.has(id) && live.get(id)) survivors.add(id);
      recordDeletion(db, table, row.id, 'forget', {
        causeId: evidence.find(id => forgotten.has(id)),
      });
      retired.push(row.id);
    }
    hideRows(db, table, retired);
    taken[table] += retired.length;
    taken.derived.push(...retired);
  }
  requeueEvidence(db, survivors);
}

/**
 * Who else still holds the text, and who may hold some of it. After a forget,
 * only rows that can be shown count.
 */
function otherHolders(
  db: Database,
  { row, similarSources }: Removal,
  texts: MemoryText[],
  purge: boolean,
): Pick<ForgetResult, 'alsoHeldBy' | 'mayAlsoHold' | 'heldByOtherAgents'> {
  const search = new HolderSearch(texts);
  const quoted: string[] = [];
  const similar = new Set(similarSources);
  let foreign = 0;
  for (const table of MEMORY_TABLES) {
    for (const other of memoryRows(db, table, purge ? '1' : `NOT (${HIDDEN_ROW[table]})`)) {
      const held = search.heldBy(new MemoryText(other));
      if (held === 'quoted' && other.agent !== row.agent) foreign++;
      else if (held === 'quoted') quoted.push(other.id);
      else if (held === 'similar' && other.agent === row.agent) similar.add(other.id);
    }
  }
  const mayHold = [...similar].filter(id => !quoted.includes(id));
  return {
    ...(quoted.length > 0 ? { alsoHeldBy: quoted.slice(0, MAX_NAMED) } : {}),
    ...(mayHold.length > 0 ? { mayAlsoHold: mayHold.slice(0, MAX_NAMED) } : {}),
    ...(foreign > 0 ? { heldByOtherAgents: foreign } : {}),
  };
}

function promotedFiles(db: Database, memoryIds: string[]): string[] {
  const rows = db
    .prepare('SELECT value FROM audrey_config WHERE key GLOB ?')
    .all(`${PROMOTION_LEDGER_PREFIX}*`) as Array<{ value: string }>;
  const paths = rows.flatMap(({ value }) => {
    const record = safeJsonParse<{ memory_id?: string; absolute_path?: string }>(value, {});
    return record.absolute_path && memoryIds.includes(record.memory_id ?? '')
      ? [record.absolute_path]
      : [];
  });
  return [...new Set(paths)].filter(path => existsSync(path));
}

/**
 * Forgets or purges the memory that `select` picks. Everything that only reads
 * is done before the writer lock is taken, because reading the event log takes
 * over a second in a large store and Guard hooks need the lock. `select` runs
 * again under it, so what goes is still what was asked for.
 */
function removeMemory(
  db: Database,
  select: () => string | null,
  purge: boolean,
  plan?: Removal,
): ForgetResult | null {
  const planned = select();
  if (planned === null) return null;
  let removal = plan?.row.id === planned ? plan : planRemoval(db, planned, purge);
  removal.search.find();
  const texts = new Set<MemoryText>();
  const taken: Taken = { episodes: 0, semantics: 0, procedures: 0, derived: [] };

  /** Under the lock: brings the plan up to date, or returns false if nothing is to go. */
  const settle = (): boolean => {
    const id = select();
    if (id === null) return false;
    if (id !== removal.row.id || !stillStands(db, removal)) removal = planRemoval(db, id, purge);
    removal.search.find();
    texts.add(new MemoryText(removal.row));
    for (const { text } of removal.episodes) texts.add(text);
    return true;
  };

  // Most deletions are one short transaction. One that touches a great deal is
  // not. What was asked for is settled before any of it goes, and the named
  // memory goes last, so that the deletion can be repeated if it stops.
  const isNamed = ({ id }: Going): boolean => id === removal.row.id;
  let started = false;
  let wasGone = false;
  if (removal.episodes.length > ROWS_PER_TURN || removal.search.found.length > EVENTS_PER_TURN) {
    if (!db.transaction(settle).immediate()) return null;
    started = true;
    clearInTurns(db, removal.search, purge);
    const others = removal.episodes.filter(episode => !isNamed(episode));
    if (purge && others.length > ROWS_PER_TURN) {
      inTurns(db, () => {
        requestLogTruncation(db);
        purgeEpisodes(db, others.splice(0, ROWS_PER_TURN), taken, removal.search, removal.row.id);
        return others.length > 0;
      });
      removal = { ...removal, episodes: removal.episodes.filter(isNamed) };
    }
    const { id } = removal.row;
    select = () => id;
  }

  const finish = db.transaction((): boolean => {
    // Another process may have deleted the named memory since. Then it is gone,
    // as asked, and the result says what else is.
    wasGone = started && !isStored(db, removal);
    if (wasGone) return true;
    if (!settle()) return false;
    const { table, row, episodes, search } = removal;
    search.clear();
    if (purge) {
      requestLogTruncation(db);
      purgeEpisodes(db, episodes, taken, search, row.id);
    } else hideEpisodes(db, episodes, taken, search, row.id);
    if (table !== 'episodes') {
      recordDeletion(db, table, row.id, purge ? 'purge' : 'forget', {
        eventsCleared: search.cleared.get(row.id),
      });
      (purge ? purgeRows : hideRows)(db, table, [row.id]);
    }
    return true;
  });
  if (!finish.immediate()) return null;

  const { table, row, keptSources } = removal;
  const episodesToo = taken.episodes - (table === 'episodes' && !wasGone ? 1 : 0);
  const files = promotedFiles(db, [row.id, ...taken.derived]);
  return {
    id: row.id,
    type: MEMORY_TYPES[table],
    purged: purge,
    ...(purge && (table === 'episodes' || taken.derived.length > 0)
      ? { cascadedSemantics: taken.semantics, cascadedProcedures: taken.procedures }
      : {}),
    ...(!purge && taken.derived.length > 0 ? { retired: taken.derived.slice(0, MAX_NAMED) } : {}),
    ...(episodesToo > 0 ? { cascadedEpisodes: episodesToo } : {}),
    ...(keptSources.length > 0 ? { keptSources: keptSources.slice(0, MAX_NAMED) } : {}),
    ...otherHolders(db, removal, [...texts], purge),
    ...(files.length > 0 ? { promotedFiles: files } : {}),
  };
}

export function forgetMemory(
  db: Database,
  id: string,
  { purge = false }: { purge?: boolean } = {},
): ForgetResult {
  if (typeof id !== 'string' || !id.trim()) throw new Error('id must be a non-empty string');
  if (typeof purge !== 'boolean') throw new Error('purge must be a boolean');
  const run = () => removeMemory(db, () => id, purge)!;
  return purge ? overwritingDeleted(db, run) : run();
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

// Bounds the memory one pass over the event log needs for its search index,
// which has an entry for every character. Notes run from ten to 50,000 of them.
const EVENT_TEXT_BATCH_CHARS = 500_000;

function* eventTextBatches(memories: Iterable<DeletedMemory>): Generator<DeletedMemory[]> {
  let batch: DeletedMemory[] = [];
  let chars = 0;
  for (const memory of memories) {
    if (batch.length > 0 && chars + memory.content.length > EVENT_TEXT_BATCH_CHARS) {
      yield batch;
      batch = [];
      chars = 0;
    }
    batch.push(memory);
    chars += memory.content.length;
  }
  if (batch.length > 0) yield batch;
}

/** Clears the text of dead rows, and of what a purge of them takes along, from the event log. */
function clearDeadEventText(
  db: Database,
  dead: Record<MemoryTable, MemoryRow[]>,
): Map<string, number> {
  // A consolidated memory the user named goes for its own sake. Any other
  // dead one was corrected, retired or decayed, and its sources may be live.
  const named = new Set(
    (
      db
        .prepare(
          "SELECT DISTINCT memory_id AS id FROM memory_deletions WHERE kind = 'forget' AND cause_id IS NULL",
        )
        .all() as IdRow[]
    ).map(row => row.id),
  );
  const memories = new Map<string, DeletedMemory>();
  for (const row of dead.episodes) memories.set(row.id, row);
  const ids = [...memories.keys()];
  for (const table of DERIVED_TABLES) {
    for (const row of [...dead[table], ...derivedRows(db, table, ids)]) {
      memories.set(row.id, { ...row, wholeOnly: !named.has(row.id) });
    }
  }
  const cleared = new Map<string, number>();
  for (const batch of eventTextBatches(memories.values())) {
    const search = new EventTextSearch(db, batch);
    search.find();
    clearInTurns(db, search, true);
    for (const [id, count] of search.cleared) cleared.set(id, count);
  }
  return cleared;
}

export function purgeMemories(db: Database): PurgeResult {
  return overwritingDeleted(db, () => {
    const dead = {
      episodes: memoryRows(db, 'episodes', DEAD_ROW.episodes),
      semantics: memoryRows(db, 'semantics', DEAD_ROW.semantics),
      procedures: memoryRows(db, 'procedures', DEAD_ROW.procedures),
    };
    // Dead rows are already hidden, so they can go a few at a time, and their
    // event text first. Stopping partway leaves the rest for the next purge,
    // as it does a row that died after the event log was read.
    const cleared = clearDeadEventText(db, dead);
    const search = { cleared, covers: () => true };
    const taken: Taken = { episodes: 0, semantics: 0, procedures: 0, derived: [] };
    for (const table of MEMORY_TABLES) {
      const ids = dead[table].map(row => row.id);
      if (ids.length === 0) continue;
      inTurns(db, () => {
        requestLogTruncation(db);
        // Episode cascades run first, so derived rows are counted once. A row
        // that was brought back in the meantime stays.
        const rows = memoryRows(
          db,
          table,
          `id IN ${LISTED_IDS} AND ${DEAD_ROW[table]}`,
          JSON.stringify(ids.splice(0, ROWS_PER_TURN)),
        );
        if (table === 'episodes') {
          purgeEpisodes(
            db,
            rows.map(({ id }) => ({ id, causeId: null })),
            taken,
            search,
          );
        } else {
          for (const { id } of rows) {
            recordDeletion(db, table, id, 'purge', { eventsCleared: cleared.get(id) });
          }
          purgeRows(
            db,
            table,
            rows.map(row => row.id),
          );
          taken[table] += rows.length;
        }
        return ids.length > 0;
      });
    }
    const { episodes, semantics, procedures } = taken;
    return { episodes, semantics, procedures };
  });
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
  const select = (): string | null =>
    buffer
      ? nearestMatch(db, buffer, minSimilarity, owner)
      : literalMatch(db, query, minSimilarity, owner);
  const id = select();
  if (id === null) return null;
  // Reading a large event log takes a while. A server answers others meanwhile.
  const plan = planRemoval(db, id, purge);
  const pages = plan.search.pages();
  while (!pages.next().done) await nextTurn();
  const run = () => removeMemory(db, select, purge, plan);
  return purge ? overwritingDeleted(db, run) : run();
}
