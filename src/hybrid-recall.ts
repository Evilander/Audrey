/**
 * Hybrid retrieval: vector KNN + FTS5 BM25, combined into one relevance per
 * document.
 *
 * Both signals are read on the same 0 to 1 scale. Vector search gives the
 * cosine similarity. Keyword search gives the share of the query's words a
 * memory holds, weighted by how rare each word is (see planKeywordSearch in
 * fts.ts). They combine as
 *     relevance = similarity + share - similarity * share
 * so either signal can make a memory relevant, agreement counts for more than
 * either alone, and a signal that isn't available leaves the other unchanged.
 *
 * Confidence takes no part in this. How far a memory can be trusted says
 * nothing about whether it answers the query.
 */

import Database from './sqlite.js';
import type {
  EpisodeRow,
  SemanticRow,
  ProceduralRow,
  MemoryType,
  RecallResult,
  RetrievalMode,
} from './types.js';
import {
  keywordTerms,
  planKeywordSearch,
  searchFTSEpisodes,
  searchFTSSemantics,
  searchFTSProcedures,
  type FTSMatch,
  type FTSTable,
} from './fts.js';
import {
  compareResults,
  scoreEpisodicRow,
  scoreSemanticRow,
  scoreProceduralRow,
  withRelevance,
  type RecallScoringOptions,
} from './recall-scoring.js';

export interface KeywordHit {
  id: string;
  /** Share of the query's rarity-weighted words this memory holds, 0 to 1. */
  share: number;
}

export function keywordHitsByType(
  db: Database,
  query: string,
  types: MemoryType[],
  limit: number,
  agentFilter: string | undefined = undefined,
  includeDormant: boolean = false,
): Map<MemoryType, KeywordHit[]> {
  const terms = keywordTerms(query);
  const out = new Map<MemoryType, KeywordHit[]>();
  if (terms.length === 0) return out;
  const agent = agentFilter ?? null;
  const add = (type: MemoryType, table: FTSTable, search: (match: string) => FTSMatch[]): void => {
    const plan = planKeywordSearch(db, table, terms);
    if (!plan) return;
    // bm25() is negative, with the best match lowest.
    out.set(
      type,
      search(plan.match).map(({ id, rank }) => ({ id, share: Math.min(1, -rank / plan.fullRank) })),
    );
  };
  if (types.includes('episodic')) {
    add('episodic', 'fts_episodes', match => searchFTSEpisodes(db, match, limit, agent));
  }
  if (types.includes('semantic')) {
    add('semantic', 'fts_semantics', match =>
      searchFTSSemantics(db, match, limit, agent, includeDormant),
    );
  }
  if (types.includes('procedural')) {
    add('procedural', 'fts_procedures', match =>
      searchFTSProcedures(db, match, limit, agent, includeDormant),
    );
  }
  return out;
}

const VECTOR_TABLES: Record<MemoryType, string> = {
  episodic: 'vec_episodes',
  semantic: 'vec_semantics',
  procedural: 'vec_procedures',
};

// KNN returns only the nearest rows. A keyword hit outside them still has a
// distance to the query, and without it the two could not be compared.
function similarityTo(
  db: Database,
  type: MemoryType,
  queryBuffer: Buffer | undefined,
): (id: string) => number {
  if (!queryBuffer) return () => 0;
  let statement: ReturnType<Database['prepare']> | undefined;
  return id => {
    try {
      statement ??= db.prepare(
        `SELECT 1.0 - vec_distance_cosine(embedding, ?) AS similarity FROM ${VECTOR_TABLES[type]} WHERE id = ?`,
      );
      const row = statement.get(queryBuffer, id) as { similarity: number } | undefined;
      return row?.similarity ?? 0;
    } catch {
      // The vector pass has already reported an unreadable table. The keyword
      // match still stands without it.
      return 0;
    }
  };
}

function loadFtsOnlyEpisode(
  db: Database,
  id: string,
  similarity: number,
  includePrivate: boolean,
  filters: FuseFilters | undefined,
  agentFilter?: string,
  scoring: RecallScoringOptions = {},
): RecallResult | null {
  const row = db
    .prepare(
      `
    SELECT *
    FROM episodes WHERE id = ?
  `,
    )
    .get(id) as EpisodeRow | undefined;
  if (!row) return null;
  if (agentFilter && row.agent !== agentFilter) return null;
  if (row.superseded_by) return null;
  if (!includePrivate && row.private) return null;
  if (filters && !passesFilters(row, filters)) return null;
  return scoreEpisodicRow(row, similarity, scoring);
}

function loadFtsOnlySemantic(
  db: Database,
  id: string,
  similarity: number,
  includePrivate: boolean,
  includeDormant: boolean,
  filters: FuseFilters | undefined,
  agentFilter?: string,
  scoring: RecallScoringOptions = {},
): RecallResult | null {
  const row = db
    .prepare(
      `
    SELECT *
    FROM semantics WHERE id = ?
  `,
    )
    .get(id) as SemanticRow | undefined;
  if (!row) return null;
  if (agentFilter && row.agent !== agentFilter) return null;
  if (!includePrivate && row.private) return null;
  const allowed = includeDormant
    ? ['active', 'context_dependent', 'dormant']
    : ['active', 'context_dependent'];
  if (!allowed.includes(row.state)) return null;
  if (filters && !passesDateFilters(row.created_at, filters)) return null;
  return scoreSemanticRow(row, similarity, scoring);
}

function loadFtsOnlyProcedural(
  db: Database,
  id: string,
  similarity: number,
  includePrivate: boolean,
  includeDormant: boolean,
  filters: FuseFilters | undefined,
  agentFilter?: string,
  scoring: RecallScoringOptions = {},
): RecallResult | null {
  const row = db
    .prepare(
      `
    SELECT *
    FROM procedures WHERE id = ?
  `,
    )
    .get(id) as ProceduralRow | undefined;
  if (!row) return null;
  if (agentFilter && row.agent !== agentFilter) return null;
  if (!includePrivate && row.private) return null;
  const allowed = includeDormant
    ? ['active', 'context_dependent', 'dormant']
    : ['active', 'context_dependent'];
  if (!allowed.includes(row.state)) return null;
  if (filters && !passesDateFilters(row.created_at, filters)) return null;
  return scoreProceduralRow(row, similarity, scoring);
}

export interface FuseFilters {
  tags?: string[];
  sources?: string[];
  after?: string;
  before?: string;
}

function passesDateFilters(createdAt: string | null | undefined, filters: FuseFilters): boolean {
  if (!createdAt) return true;
  if (filters.after && createdAt <= filters.after) return false;
  if (filters.before && createdAt >= filters.before) return false;
  return true;
}

function matchesTagFilters(rowTags: string[], requiredTags: string[] | undefined): boolean {
  if (!requiredTags?.length) return true;
  return requiredTags.every(tag => rowTags.includes(tag));
}

function passesFilters(row: EpisodeRow, filters: FuseFilters): boolean {
  if (!passesDateFilters(row.created_at, filters)) return false;
  if (filters.sources?.length && !filters.sources.includes(row.source)) return false;
  if (filters.tags?.length) {
    let rowTags: string[] = [];
    try {
      const parsed: unknown = row.tags ? JSON.parse(row.tags) : [];
      if (Array.isArray(parsed)) rowTags = parsed.map(String);
    } catch {
      rowTags = [];
    }
    if (!matchesTagFilters(rowTags, filters.tags)) return false;
  }
  return true;
}

export interface FuseInput extends RecallScoringOptions {
  vectorResults: RecallResult[];
  keywordHits: Map<MemoryType, KeywordHit[]>;
  mode: RetrievalMode;
  /** The embedded query, for the similarity of hits only keywords found. */
  queryBuffer?: Buffer;
  includePrivate?: boolean;
  includeDormant?: boolean;
  minConfidence?: number;
  filters?: FuseFilters;
  agentFilter?: string;
}

export function fuseResults(db: Database, input: FuseInput): RecallResult[] {
  const { vectorResults, keywordHits, mode, filters, agentFilter } = input;
  const includePrivate = input.includePrivate ?? false;
  const includeDormant = input.includeDormant ?? false;
  const minConfidence = input.minConfidence ?? 0;
  const scoring: RecallScoringOptions = {
    now: input.now ?? new Date(),
    confidenceConfig: input.confidenceConfig,
    includeProvenance: input.includeProvenance,
  };

  if (mode === 'vector') return vectorResults;

  const candidates = mode === 'keyword' ? [] : [...vectorResults];
  const known = new Set(candidates.map(result => result.id));
  const shares = new Map<string, number>();

  for (const [type, hits] of keywordHits) {
    const similarity = similarityTo(db, type, input.queryBuffer);
    for (const { id, share } of hits) {
      shares.set(id, share);
      if (known.has(id)) continue;
      let result: RecallResult | null;
      if (type === 'episodic') {
        result = loadFtsOnlyEpisode(
          db,
          id,
          similarity(id),
          includePrivate,
          filters,
          agentFilter,
          scoring,
        );
      } else if (type === 'semantic') {
        result = loadFtsOnlySemantic(
          db,
          id,
          similarity(id),
          includePrivate,
          includeDormant,
          filters,
          agentFilter,
          scoring,
        );
      } else {
        result = loadFtsOnlyProcedural(
          db,
          id,
          similarity(id),
          includePrivate,
          includeDormant,
          filters,
          agentFilter,
          scoring,
        );
      }
      if (result) candidates.push(result);
    }
  }

  return candidates
    .filter(result => result.confidence >= minConfidence)
    .map(result => {
      const share = shares.get(result.id) ?? 0;
      const relevance = result.relevance + share - result.relevance * share;
      return withRelevance(result, relevance, input.confidenceConfig);
    })
    .sort(compareResults);
}
