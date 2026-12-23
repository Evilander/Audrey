/**
 * FTS5 full-text search for Audrey memories.
 * Creates virtual tables alongside vec0 tables for hybrid retrieval.
 */

import Database from './sqlite.js';

/** Words that say how a question is asked rather than what it is about. */
export const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'at',
  'be',
  'by',
  'did',
  'do',
  'does',
  'find',
  'for',
  'from',
  'give',
  'had',
  'has',
  'have',
  'how',
  'i',
  'in',
  'is',
  'it',
  'lookup',
  'me',
  'my',
  'now',
  'of',
  'on',
  'or',
  'our',
  's',
  'she',
  'show',
  'that',
  'the',
  'their',
  'them',
  'there',
  'they',
  'this',
  'tell',
  'to',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'with',
  'would',
  'you',
  'your',
]);

// One long prompt must not turn into hundreds of index scans. The words past
// this point add almost nothing to the ranking.
const MAX_QUERY_TERMS = 64;

// How many rare words a query is assumed to carry at least; see fullMatchRank.
const MIN_RARE_TERMS = 3;

export type FTSTable = 'fts_episodes' | 'fts_semantics' | 'fts_procedures';

export interface FTSMatch {
  id: string;
  agent: string;
  rank: number;
}

export function createFTSTables(db: Database): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS fts_episodes
      USING fts5(id UNINDEXED, content, tags, tokenize='porter unicode61');
    CREATE VIRTUAL TABLE IF NOT EXISTS fts_semantics
      USING fts5(id UNINDEXED, content, tokenize='porter unicode61');
    CREATE VIRTUAL TABLE IF NOT EXISTS fts_procedures
      USING fts5(id UNINDEXED, content, tokenize='porter unicode61');
  `);
}

export function hasFTSTables(db: Database): boolean {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='fts_episodes'")
    .get() as { c: number };
  return row.c > 0;
}

export function insertFTSEpisode(
  db: Database,
  id: string,
  content: string,
  tags?: string | string[] | null,
): void {
  const tagsText = tags ? (Array.isArray(tags) ? tags.join(' ') : tags) : '';
  db.prepare('INSERT INTO fts_episodes(id, content, tags) VALUES (?, ?, ?)').run(
    id,
    content,
    tagsText,
  );
}

export function insertFTSSemantic(db: Database, id: string, content: string): void {
  db.prepare('INSERT INTO fts_semantics(id, content) VALUES (?, ?)').run(id, content);
}

export function insertFTSProcedure(db: Database, id: string, content: string): void {
  db.prepare('INSERT INTO fts_procedures(id, content) VALUES (?, ?)').run(id, content);
}

export function deleteFTSEpisode(db: Database, id: string): void {
  db.prepare('DELETE FROM fts_episodes WHERE id = ?').run(id);
}

export function deleteFTSSemantic(db: Database, id: string): void {
  db.prepare('DELETE FROM fts_semantics WHERE id = ?').run(id);
}

export function deleteFTSProcedure(db: Database, id: string): void {
  db.prepare('DELETE FROM fts_procedures WHERE id = ?').run(id);
}

/**
 * Search episodes via FTS5 BM25.
 */
export function searchFTSEpisodes(
  db: Database,
  query: string,
  limit: number = 30,
  agentFilter: string | null = null,
): FTSMatch[] {
  const agentClause = agentFilter ? 'AND e.agent = ?' : '';
  const params = agentFilter ? [query, agentFilter, limit] : [query, limit];
  return db
    .prepare(
      `
    SELECT f.id, e.agent, bm25(fts_episodes) AS rank
    FROM fts_episodes f
    JOIN episodes e ON e.id = f.id
    WHERE fts_episodes MATCH ?
      AND e.superseded_by IS NULL
      ${agentClause}
    ORDER BY rank
    LIMIT ?
  `,
    )
    .all(...params) as FTSMatch[];
}

export function searchFTSSemantics(
  db: Database,
  query: string,
  limit: number = 30,
  agentFilter: string | null = null,
  includeDormant: boolean = false,
): FTSMatch[] {
  const agentClause = agentFilter ? 'AND s.agent = ?' : '';
  const params = agentFilter ? [query, agentFilter, limit] : [query, limit];
  return db
    .prepare(
      `
    SELECT f.id, s.agent, bm25(fts_semantics) AS rank
    FROM fts_semantics f
    JOIN semantics s ON s.id = f.id
    WHERE fts_semantics MATCH ?
      AND s.state IN ('active', 'context_dependent'${includeDormant ? ", 'dormant'" : ''})
      ${agentClause}
    ORDER BY rank
    LIMIT ?
  `,
    )
    .all(...params) as FTSMatch[];
}

export function searchFTSProcedures(
  db: Database,
  query: string,
  limit: number = 30,
  agentFilter: string | null = null,
  includeDormant: boolean = false,
): FTSMatch[] {
  const agentClause = agentFilter ? 'AND p.agent = ?' : '';
  const params = agentFilter ? [query, agentFilter, limit] : [query, limit];
  return db
    .prepare(
      `
    SELECT f.id, p.agent, bm25(fts_procedures) AS rank
    FROM fts_procedures f
    JOIN procedures p ON p.id = f.id
    WHERE fts_procedures MATCH ?
      AND p.state IN ('active', 'context_dependent'${includeDormant ? ", 'dormant'" : ''})
      ${agentClause}
    ORDER BY rank
    LIMIT ?
  `,
    )
    .all(...params) as FTSMatch[];
}

/** Rebuild all three indexes in one transaction, including on a migration retry. */
export function backfillFTS(db: Database): void {
  // FTS5 only enforces uniqueness on rowid. The unindexed memory id cannot
  // prevent duplicate hits with INSERT OR IGNORE.
  db.transaction(() => {
    db.exec(`
      DELETE FROM fts_episodes;
      INSERT INTO fts_episodes(id, content, tags)
        SELECT id, content,
          CASE WHEN json_valid(tags) THEN
            CASE WHEN json_type(tags) = 'array'
              THEN coalesce((SELECT group_concat(value, ' ') FROM json_each(episodes.tags)), '')
              ELSE '' END
          ELSE '' END
        FROM episodes;
      DELETE FROM fts_semantics;
      INSERT INTO fts_semantics(id, content) SELECT id, content FROM semantics;
      DELETE FROM fts_procedures;
      INSERT INTO fts_procedures(id, content) SELECT id, content FROM procedures;
    `);
  }).immediate();
}

/**
 * The distinct words of a query worth searching for. Only letters, digits and
 * underscores survive, so nothing in a query can reach FTS5 as syntax.
 */
export function keywordTerms(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(word => /[\p{L}\p{N}]/u.test(word) && !STOPWORDS.has(word));
  return [...new Set(words)].slice(0, MAX_QUERY_TERMS);
}

/**
 * Match memories holding any of the terms and leave the order to bm25. FTS5
 * requires every term by default, which no memory satisfies for a sentence.
 * Each term is quoted, so NOT and NEAR are words here and not operators.
 */
export function matchAnyTerm(terms: readonly string[]): string {
  return terms.map(term => `"${term}"`).join(' OR ');
}

/**
 * The bm25 magnitude that counts as holding the whole query: a memory of
 * average length containing every term once. bm25 has no scale of its own and
 * can't be compared between tables, so a hit is read as a share of this value.
 *
 * The unit is the weight of a word that only one memory holds. A word no
 * memory holds counts the same, or in a store of two or three memories the
 * missing words would drown out the ones that match. A short query is measured
 * as if it carried MIN_RARE_TERMS such words. Otherwise "thanks" would be a
 * perfect match for every memory using it.
 */
export function fullMatchRank(db: Database, table: FTSTable, terms: readonly string[]): number {
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM ${table}_docsize`).get() as { c: number }).c;
  const matching = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${table} MATCH ?`);
  // The weight FTS5 gives a term inside bm25(), including its lower bound.
  const weight = (matches: number): number =>
    Math.max(1e-6, Math.log((total - matches + 0.5) / (matches + 0.5)));
  let queryWeight = 0;
  for (const term of terms) {
    const matches = (matching.get(matchAnyTerm([term])) as { c: number }).c;
    queryWeight += weight(Math.max(1, matches));
  }
  return Math.max(queryWeight, MIN_RARE_TERMS * weight(1));
}
