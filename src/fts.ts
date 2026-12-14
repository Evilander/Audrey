/**
 * FTS5 full-text search for Audrey memories.
 * Creates virtual tables alongside vec0 tables for hybrid retrieval.
 */

import Database from './sqlite.js';

export interface FTSMatch {
  id: string;
  content: string;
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
    SELECT f.id, f.content, e.agent, bm25(fts_episodes) AS rank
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
    SELECT f.id, f.content, s.agent, bm25(fts_semantics) AS rank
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
    SELECT f.id, f.content, p.agent, bm25(fts_procedures) AS rank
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
 * Sanitize FTS5 query — escape special characters.
 */
export function sanitizeFTSQuery(query: string): string {
  return query
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .replace(/\bAND\b|\bOR\b|\bNOT\b|\bNEAR\b/gi, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}
