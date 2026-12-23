import Database from './sqlite.js';
import type {
  ConfidenceConfig,
  EmbeddingProvider,
  EpisodeRow,
  MemoryType,
  RecallError,
  ProceduralRow,
  RecallOptions,
  RecallResult,
  RecallResults,
  SemanticRow,
} from './types.js';
import { sourceReliability } from './confidence.js';
import { assertEmbedding } from './embedding.js';
import { groundingForMemories, describeBrokenGrounding, groundingModifier } from './grounding.js';
import { requireAgent, resolveMemoryScope, safeJsonParse } from './utils.js';
import { STOPWORDS } from './fts.js';
import { fuseResults, keywordHitsByType, type KeywordHit } from './hybrid-recall.js';
import {
  compareResults,
  scoreEpisodicRow,
  scoreSemanticRow,
  scoreProceduralRow,
  withRelevance,
} from './recall-scoring.js';
import type { ProfileRecorder } from './profile.js';

const IDENTIFIER_TERMS = new Set([
  'account',
  'api',
  'credential',
  'id',
  'identifier',
  'key',
  'number',
  'passport',
  'password',
  'secret',
  'ssn',
  'token',
]);

interface VectorTableCounts {
  episodic: number;
  semantic: number;
  procedural: number;
}

interface VectorCountsRow {
  episodic: number;
  semantic: number;
  procedural: number;
}

interface CountRow {
  c: number;
}

interface EpisodeWithSimilarity extends EpisodeRow {
  similarity: number;
}

interface SemanticWithSimilarity extends SemanticRow {
  similarity: number;
}

interface ProceduralWithSimilarity extends ProceduralRow {
  similarity: number;
  // The procedures table has no such column yet, so this is always
  // undefined today (a no-op bonus) until the schema adds it — declared
  // optional here so computeProceduralConfidence can read it now and start
  // getting real values as soon as the column exists, with no further
  // changes to this file.
  source_type_diversity?: number;
}

interface RecallFilters {
  tags?: string[];
  sources?: string[];
  after?: string;
  before?: string;
  agent?: string;
}

type RecallInternalOptions = RecallOptions & {
  confidenceConfig?: ConfidenceConfig;
  profile?: ProfileRecorder;
  onPartialFailure?: (error: RecallError) => void;
};

function matchesTagFilters(rowTags: string[], requiredTags: string[] | undefined): boolean {
  if (!requiredTags?.length) return true;
  return requiredTags.every(tag => rowTags.includes(tag));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function recordPartialFailure(
  options: RecallInternalOptions,
  type: RecallError['type'],
  stage: string,
  err: unknown,
): void {
  options.onPartialFailure?.({
    type,
    stage,
    message: errorMessage(err),
  });
}

function vectorTableForType(type: MemoryType): 'vec_episodes' | 'vec_semantics' | 'vec_procedures' {
  if (type === 'episodic') return 'vec_episodes';
  if (type === 'semantic') return 'vec_semantics';
  return 'vec_procedures';
}

function reportMissingVectorTables(
  db: Database,
  searchTypes: MemoryType[],
  options: RecallInternalOptions,
): void {
  for (const type of searchTypes) {
    const table = vectorTableForType(type);
    try {
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table) as { name?: string } | undefined;
      if (!row?.name) {
        recordPartialFailure(
          options,
          type,
          'recall.vector_counts',
          new Error(`Missing vector table ${table}`),
        );
      }
    } catch (err) {
      recordPartialFailure(options, type, 'recall.vector_counts', err);
    }
  }
}

function tokenize(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function significantTokens(text: string): string[] {
  return tokenize(text).filter(token => !STOPWORDS.has(token));
}

type TokenReader = (content: string) => Set<string>;

// Judging duplicates compares the same few memories against each other over and
// over, and some of them are long.
function tokenReader(): TokenReader {
  const seen = new Map<string, Set<string>>();
  return content => {
    let tokens = seen.get(content);
    if (!tokens) {
      tokens = new Set(significantTokens(content));
      seen.set(content, tokens);
    }
    return tokens;
  };
}

function lexicalCoverage(queryTokens: string[], contentTokens: Set<string>): number {
  if (queryTokens.length === 0) return 1;
  let matched = 0;
  for (const token of queryTokens) {
    if (contentTokens.has(token)) matched++;
  }
  return matched / queryTokens.length;
}

function hasIdentifierIntent(query: string): boolean {
  const normalized = String(query || '').toLowerCase();
  const asksForValue = /\b(find|give|lookup|show|tell|what|which)\b/.test(normalized);
  const mentionsIdentifier =
    /\b(account number|api key|credential|id|identifier|key|number|passport number|password|secret|ssn|token)\b/.test(
      normalized,
    );
  return asksForValue && mentionsIdentifier;
}

function looksLikeIdentifierValue(raw: string): boolean {
  const value = raw.replace(/^["']|["']$/g, '').replace(/[.,;]+$/, '');
  if (value.length < 4) return false;
  if (/^sk-[a-z0-9_-]{4,}$/i.test(value)) return true;
  if (/^\d{4,}$/.test(value)) return true;
  if (/[a-z]/i.test(value) && /\d/.test(value)) return true;
  return /[_@./-]/.test(value) && /[a-z0-9]/i.test(value);
}

function hasIdentifierValueEvidence(content: string): boolean {
  if (/\bsk-[a-z0-9_-]{4,}\b/i.test(content)) return true;

  const labeledValue =
    /\b(?:account(?:\s+(?:id|number))?|api\s+key|credential|id|identifier|passport(?:\s+(?:id|number))?|password|secret|ssn|token)\b\s*(?:(?:is|equals)\s+|[:=]\s*|\s+)(["']?[a-z0-9][a-z0-9_.:@/-]*["']?)/gi;
  for (const match of content.matchAll(labeledValue)) {
    if (looksLikeIdentifierValue(match[1]!)) return true;
  }
  return false;
}

function identifierKinds(text: string): Set<string> {
  const normalized = String(text || '').toLowerCase();
  const kinds = new Set<string>();
  if (/\baccount\b/.test(normalized)) kinds.add('account');
  if (/\bpassport\b/.test(normalized)) kinds.add('passport');
  if (/\b(?:ssn|social security)\b/.test(normalized)) kinds.add('ssn');
  if (/\b(?:api\s+key|credential|key|password|secret|token)\b/.test(normalized)) {
    kinds.add('credential');
  }
  if (/\b(?:id|identifier)\b/.test(normalized)) kinds.add('id');
  if (kinds.size === 0 && /\bnumber\b/.test(normalized)) kinds.add('number');
  return kinds;
}

function hasIdentifierAnchor(query: string, content: string): boolean {
  const queryTokens = significantTokens(query);
  const contentTokens = new Set(significantTokens(content));
  const queryKinds = identifierKinds(query);
  const contentKinds = identifierKinds(content);
  if (![...queryKinds].some(kind => contentKinds.has(kind))) return false;

  const contextTokens = queryTokens.filter(token => !IDENTIFIER_TERMS.has(token));
  return contextTokens.length === 0 || contextTokens.every(token => contentTokens.has(token));
}

// Counts distinct words. Counting repeats would let a long memory that keeps
// using a few common words pass for a copy of any short one.
function overlapRatio(tokensA: Set<string>, tokensB: Set<string>): number {
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let matched = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) matched++;
  }
  return matched / Math.min(tokensA.size, tokensB.size);
}

function reliabilityForRecallSource(source: string): number {
  if (source === 'consolidation') {
    return sourceReliability('tool-result');
  }
  return sourceReliability(source);
}

// Two memories making the same claim are both relevant to it, so which one to
// show is a question of trust. This is the one comparison that weighs confidence.
function claimWeight(entry: RecallResult): number {
  return entry.score * entry.confidence;
}

function shouldSuppressDuplicate(
  existing: RecallResult,
  candidate: RecallResult,
  tokensOf: TokenReader,
): boolean {
  if (existing.type !== candidate.type) return false;
  const overlap = overlapRatio(tokensOf(existing.content), tokensOf(candidate.content));
  if (overlap < 0.5) return false;
  const existingReliability = reliabilityForRecallSource(existing.source);
  const candidateReliability = reliabilityForRecallSource(candidate.source);

  if (existingReliability === candidateReliability) {
    // The reliability gap below can never fire for two results from the same
    // source class (e.g. two consolidation-derived semantics both at 0.85),
    // so an equal-reliability duplicate pair falls back to the claim weight,
    // with a deterministic id tiebreak so ordering never depends on iteration
    // order. With no reliability signal to lean on, the general 0.5 overlap
    // gate is too loose here — "low salience episode memory" and "high
    // salience episode memory" clear it while describing opposite things, so
    // this branch additionally requires near-identical content before treating
    // the pair as a duplicate at all.
    if (overlap < 0.95) return false;
    if (claimWeight(existing) > claimWeight(candidate)) return true;
    if (claimWeight(existing) < claimWeight(candidate)) return false;
    return existing.id < candidate.id;
  }

  if (existingReliability < candidateReliability) return false;
  if (existingReliability - candidateReliability < 0.2) return false;
  return claimWeight(existing) >= claimWeight(candidate) * 0.95;
}

function applyResultGuards(
  query: string,
  results: RecallResult[],
  limit: number,
  retrieval: NonNullable<RecallOptions['retrieval']>,
): RecallResult[] {
  const identifierIntent = hasIdentifierIntent(query);
  const queryTokens = significantTokens(query);
  const tokensOf = tokenReader();
  const coverageOf = (entry: RecallResult): number =>
    lexicalCoverage(queryTokens, tokensOf(entry.content));
  const eligible = results
    .filter(
      entry =>
        !identifierIntent ||
        (hasIdentifierValueEvidence(entry.content) &&
          (retrieval === 'keyword'
            ? coverageOf(entry) === 1
            : hasIdentifierAnchor(query, entry.content))),
    )
    .sort(compareResults);

  const accepted: RecallResult[] = [];
  for (const candidate of eligible) {
    if (accepted.some(existing => shouldSuppressDuplicate(existing, candidate, tokensOf))) {
      continue;
    }
    // Relevance decides the order, so the better-supported copy of a claim can
    // arrive second. It then takes the place of the weaker one.
    const kept = accepted.filter(
      existing => !shouldSuppressDuplicate(candidate, existing, tokensOf),
    );
    accepted.splice(0, accepted.length, ...kept, candidate);
    if (accepted.length >= limit) break;
  }

  return accepted.map(entry => ({ ...entry, lexicalCoverage: coverageOf(entry) }));
}

function stateClause(alias: 's' | 'p', includeDormant: boolean): string {
  return includeDormant
    ? `AND (${alias}.state = 'active' OR ${alias}.state = 'context_dependent' OR ${alias}.state = 'dormant')`
    : `AND (${alias}.state = 'active' OR ${alias}.state = 'context_dependent')`;
}

function matchesDateFilters(createdAt: string, filters: RecallFilters): boolean {
  if (filters.after && createdAt <= filters.after) return false;
  if (filters.before && createdAt >= filters.before) return false;
  return true;
}

function safeKForCount(rowCount: number, candidateK: number): number {
  return rowCount > 0 ? Math.min(candidateK, rowCount) : 0;
}

function initialCandidateK(limit: number, hasFilters: boolean): number {
  return limit * (hasFilters ? 5 : 3);
}

function retryCandidateK(initialK: number, maxVectorCount: number): number {
  return Math.min(initialK * 4, maxVectorCount);
}

function prepareRetrievalUpdate(
  db: Database,
  table: 'semantics' | 'procedures',
): (timestamp: string, id: string) => void {
  const statement = db.prepare(
    `UPDATE ${table} SET retrieval_count = retrieval_count + 1, last_reinforced_at = ? WHERE id = ?`,
  );
  return (timestamp: string, id: string): void => {
    statement.run(timestamp, id);
  };
}

function countVectorTable(
  db: Database,
  table: 'vec_episodes' | 'vec_semantics' | 'vec_procedures',
  agent?: string,
): number {
  try {
    const row = agent
      ? db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE agent = ?`).get(agent)
      : db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
    return (row as CountRow).c || 0;
  } catch {
    return 0;
  }
}

function countVectorTables(
  db: Database,
  searchTypes: MemoryType[],
  agent?: string,
): VectorTableCounts {
  const agentClause = agent ? ' WHERE agent = ?' : '';
  const params: string[] = [];
  const selectEpisodic = searchTypes.includes('episodic')
    ? `(SELECT COUNT(*) FROM vec_episodes${agentClause}) AS episodic`
    : '0 AS episodic';
  if (agent && searchTypes.includes('episodic')) params.push(agent);
  const selectSemantic = searchTypes.includes('semantic')
    ? `(SELECT COUNT(*) FROM vec_semantics${agentClause}) AS semantic`
    : '0 AS semantic';
  if (agent && searchTypes.includes('semantic')) params.push(agent);
  const selectProcedural = searchTypes.includes('procedural')
    ? `(SELECT COUNT(*) FROM vec_procedures${agentClause}) AS procedural`
    : '0 AS procedural';
  if (agent && searchTypes.includes('procedural')) params.push(agent);
  try {
    const row = db
      .prepare(
        `
      SELECT
        ${selectEpisodic},
        ${selectSemantic},
        ${selectProcedural}
    `,
      )
      .get(...params) as VectorCountsRow;
    return {
      episodic: row.episodic || 0,
      semantic: row.semantic || 0,
      procedural: row.procedural || 0,
    };
  } catch {
    return {
      episodic: searchTypes.includes('episodic') ? countVectorTable(db, 'vec_episodes', agent) : 0,
      semantic: searchTypes.includes('semantic') ? countVectorTable(db, 'vec_semantics', agent) : 0,
      procedural: searchTypes.includes('procedural')
        ? countVectorTable(db, 'vec_procedures', agent)
        : 0,
    };
  }
}

function knnEpisodic(
  db: Database,
  queryBuffer: Buffer,
  candidateK: number,
  tableCount: number,
  now: Date,
  minConfidence: number,
  includeProvenance: boolean,
  confidenceConfig: Partial<ConfidenceConfig>,
  filters: RecallFilters = {},
  includePrivate: boolean = false,
): RecallResult[] {
  const safeK = safeKForCount(tableCount, candidateK);
  if (safeK === 0) return [];
  const privateClause = includePrivate ? '' : 'AND e."private" = 0';
  const agentClause = filters.agent ? 'AND v.agent = ? AND e.agent = ?' : '';
  const params = filters.agent
    ? [queryBuffer, safeK, filters.agent, filters.agent]
    : [queryBuffer, safeK];
  const rows = db
    .prepare(
      `
    SELECT e.*, (1.0 - v.distance) AS similarity
    FROM vec_episodes v
    JOIN episodes e ON e.id = v.id
    WHERE v.embedding MATCH ?
      AND k = ?
      AND e.superseded_by IS NULL
      ${privateClause}
      ${agentClause}
  `,
    )
    .all(...params) as EpisodeWithSimilarity[];

  const results: RecallResult[] = [];
  for (const row of rows) {
    if (!matchesDateFilters(row.created_at, filters)) continue;
    if (filters.tags?.length) {
      const rowTags = safeJsonParse<string[]>(row.tags, []);
      if (!matchesTagFilters(rowTags, filters.tags)) continue;
    }
    if (filters.sources?.length && !filters.sources.includes(row.source)) continue;
    const entry = scoreEpisodicRow(row, row.similarity, {
      now,
      confidenceConfig,
      includeProvenance,
    });
    if (entry.confidence < minConfidence) continue;
    results.push(entry);
  }
  return results;
}

function knnSemantic(
  db: Database,
  queryBuffer: Buffer,
  candidateK: number,
  tableCount: number,
  now: Date,
  minConfidence: number,
  includeProvenance: boolean,
  includeDormant: boolean,
  confidenceConfig: Partial<ConfidenceConfig>,
  filters: RecallFilters = {},
  includePrivate: boolean = false,
): RecallResult[] {
  const safeK = safeKForCount(tableCount, candidateK);
  if (safeK === 0) return [];
  const privateClause = includePrivate ? '' : 'AND s."private" = 0';
  const agentClause = filters.agent ? 'AND v.agent = ? AND s.agent = ?' : '';
  const params = filters.agent
    ? [queryBuffer, safeK, filters.agent, filters.agent]
    : [queryBuffer, safeK];
  const rows = db
    .prepare(
      `
    SELECT s.*, (1.0 - v.distance) AS similarity
    FROM vec_semantics v
    JOIN semantics s ON s.id = v.id
    WHERE v.embedding MATCH ?
      AND k = ?
      ${stateClause('s', includeDormant)}
      ${privateClause}
      ${agentClause}
  `,
    )
    .all(...params) as SemanticWithSimilarity[];

  const results: RecallResult[] = [];
  for (const row of rows) {
    if (!matchesDateFilters(row.created_at, filters)) continue;
    const entry = scoreSemanticRow(row, row.similarity, {
      now,
      confidenceConfig,
      includeProvenance,
    });
    if (entry.confidence < minConfidence) continue;
    results.push(entry);
  }
  return results;
}

function knnProcedural(
  db: Database,
  queryBuffer: Buffer,
  candidateK: number,
  tableCount: number,
  now: Date,
  minConfidence: number,
  includeProvenance: boolean,
  includeDormant: boolean,
  confidenceConfig: Partial<ConfidenceConfig>,
  filters: RecallFilters = {},
  includePrivate: boolean = false,
): RecallResult[] {
  const safeK = safeKForCount(tableCount, candidateK);
  if (safeK === 0) return [];
  const privateClause = includePrivate ? '' : 'AND p."private" = 0';
  const agentClause = filters.agent ? 'AND v.agent = ? AND p.agent = ?' : '';
  const params = filters.agent
    ? [queryBuffer, safeK, filters.agent, filters.agent]
    : [queryBuffer, safeK];
  const rows = db
    .prepare(
      `
    SELECT p.*, (1.0 - v.distance) AS similarity
    FROM vec_procedures v
    JOIN procedures p ON p.id = v.id
    WHERE v.embedding MATCH ?
      AND k = ?
      ${stateClause('p', includeDormant)}
      ${privateClause}
      ${agentClause}
  `,
    )
    .all(...params) as ProceduralWithSimilarity[];

  const results: RecallResult[] = [];
  for (const row of rows) {
    if (!matchesDateFilters(row.created_at, filters)) continue;
    const entry = scoreProceduralRow(row, row.similarity, {
      now,
      confidenceConfig,
      includeProvenance,
    });
    if (entry.confidence < minConfidence) continue;
    results.push(entry);
  }
  return results;
}

export async function* recallStream(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  query: string,
  options: RecallInternalOptions = {},
): AsyncGenerator<RecallResult> {
  const {
    minConfidence = 0,
    types,
    limit = 10,
    includeProvenance = false,
    includeDormant = false,
    confidenceConfig,
    tags,
    sources,
    after,
    before,
    includePrivate = false,
    retrieval = 'hybrid',
  } = options;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError('Recall limit must be a positive integer.');
  const profile = options.profile;

  const searchTypes: MemoryType[] = types || ['episodic', 'semantic', 'procedural'];
  const now = new Date();
  const hasFilters = tags?.length || sources?.length || after || before;
  const scope = resolveMemoryScope(options.scope, 'shared');
  const agentFilter = scope === 'agent' ? requireAgent(options.agent) : undefined;
  const filters: RecallFilters = { tags, sources, after, before, agent: agentFilter };

  let vectorResults: RecallResult[] = [];
  let queryBuffer: Buffer | undefined;
  let vectorCounts: VectorTableCounts | undefined;
  let vectorCandidateK = 0;

  const runVectorPass = (
    buffer: Buffer,
    counts: VectorTableCounts,
    candidateK: number,
  ): RecallResult[] => {
    const passResults: RecallResult[] = [];

    if (searchTypes.includes('episodic')) {
      try {
        const episodic = profile
          ? profile.measureSync('recall.episodic_knn', () =>
              knnEpisodic(
                db,
                buffer,
                candidateK,
                counts.episodic,
                now,
                minConfidence,
                includeProvenance,
                confidenceConfig || {},
                filters,
                includePrivate,
              ),
            )
          : knnEpisodic(
              db,
              buffer,
              candidateK,
              counts.episodic,
              now,
              minConfidence,
              includeProvenance,
              confidenceConfig || {},
              filters,
              includePrivate,
            );
        passResults.push(...episodic);
      } catch (err) {
        recordPartialFailure(options, 'episodic', 'recall.episodic_knn', err);
      }
    }

    if (searchTypes.includes('semantic')) {
      try {
        const semantic = profile
          ? profile.measureSync('recall.semantic_knn', () =>
              knnSemantic(
                db,
                buffer,
                candidateK,
                counts.semantic,
                now,
                minConfidence,
                includeProvenance,
                includeDormant,
                confidenceConfig || {},
                filters,
                includePrivate,
              ),
            )
          : knnSemantic(
              db,
              buffer,
              candidateK,
              counts.semantic,
              now,
              minConfidence,
              includeProvenance,
              includeDormant,
              confidenceConfig || {},
              filters,
              includePrivate,
            );
        passResults.push(...semantic);
      } catch (err) {
        recordPartialFailure(options, 'semantic', 'recall.semantic_knn', err);
      }
    }

    if (searchTypes.includes('procedural')) {
      try {
        const procedural = profile
          ? profile.measureSync('recall.procedural_knn', () =>
              knnProcedural(
                db,
                buffer,
                candidateK,
                counts.procedural,
                now,
                minConfidence,
                includeProvenance,
                includeDormant,
                confidenceConfig || {},
                filters,
                includePrivate,
              ),
            )
          : knnProcedural(
              db,
              buffer,
              candidateK,
              counts.procedural,
              now,
              minConfidence,
              includeProvenance,
              includeDormant,
              confidenceConfig || {},
              filters,
              includePrivate,
            );
        passResults.push(...procedural);
      } catch (err) {
        recordPartialFailure(options, 'procedural', 'recall.procedural_knn', err);
      }
    }

    return passResults;
  };

  // Vector pass — skipped entirely in 'keyword' mode. Still runs in 'hybrid'
  // (default) and 'vector' modes so the underlying similarity + confidence
  // scoring fires as before.
  if (retrieval !== 'keyword') {
    reportMissingVectorTables(db, searchTypes, options);
    const queryVector = profile
      ? await profile.measure('recall.embedding', () => embeddingProvider.embed(query))
      : await embeddingProvider.embed(query);
    assertEmbedding(queryVector, embeddingProvider.dimensions);
    queryBuffer = profile
      ? profile.measureSync('recall.vector_to_buffer', () =>
          embeddingProvider.vectorToBuffer(queryVector),
        )
      : embeddingProvider.vectorToBuffer(queryVector);
    vectorCounts = profile
      ? profile.measureSync('recall.vector_counts', () =>
          countVectorTables(db, searchTypes, agentFilter),
        )
      : countVectorTables(db, searchTypes, agentFilter);
    vectorCandidateK = initialCandidateK(limit, Boolean(hasFilters));
    vectorResults = runVectorPass(queryBuffer, vectorCounts, vectorCandidateK);
  }

  let keywordHits = new Map<MemoryType, KeywordHit[]>();
  let ftsLookupSucceeded = false;
  if (retrieval !== 'vector') {
    const candidateK = initialCandidateK(limit, Boolean(hasFilters));
    try {
      keywordHits = profile
        ? profile.measureSync('recall.fts_lookup', () =>
            keywordHitsByType(db, query, searchTypes, candidateK, agentFilter, includeDormant),
          )
        : keywordHitsByType(db, query, searchTypes, candidateK, agentFilter, includeDormant);
      ftsLookupSucceeded = true;
    } catch (err) {
      recordPartialFailure(options, 'fts', 'recall.fts_lookup', err);
    }
  }

  const fuseAndGuard = (vectorCandidates: RecallResult[]): RecallResult[] => {
    // A blank query still embeds to some vector. The distance to it means nothing.
    const candidates = query.trim()
      ? vectorCandidates
      : vectorCandidates.map(entry => withRelevance(entry, 0));
    let resultsToGuard = candidates;
    if (retrieval !== 'vector') {
      if (ftsLookupSucceeded) {
        const fuse = (): RecallResult[] =>
          fuseResults(db, {
            vectorResults: candidates,
            keywordHits,
            mode: retrieval,
            queryBuffer,
            includePrivate,
            includeDormant,
            minConfidence,
            filters,
            agentFilter,
            now,
            confidenceConfig,
            includeProvenance,
          });
        resultsToGuard = profile ? profile.measureSync('recall.fuse_results', fuse) : fuse();
      } else if (retrieval === 'keyword') {
        resultsToGuard = [];
      }
    }

    return profile
      ? profile.measureSync('recall.result_guards', () =>
          applyResultGuards(query, resultsToGuard, limit, retrieval),
        )
      : applyResultGuards(query, resultsToGuard, limit, retrieval);
  };

  let top = fuseAndGuard(vectorResults);

  if (agentFilter && queryBuffer && vectorCounts && top.length < limit) {
    const maxPartitionCount = Math.max(
      vectorCounts.episodic,
      vectorCounts.semantic,
      vectorCounts.procedural,
    );
    const retryK = retryCandidateK(vectorCandidateK, maxPartitionCount);
    if (retryK > vectorCandidateK) {
      vectorResults = runVectorPass(queryBuffer, vectorCounts, retryK);
      top = fuseAndGuard(vectorResults);
    }
  }

  const reinforcedAt = now.toISOString();
  let updateSemantic: ((timestamp: string, id: string) => void) | undefined;
  let updateProcedural: ((timestamp: string, id: string) => void) | undefined;

  for (const entry of top) {
    if (entry.type !== 'episodic') {
      const stage = `recall.${entry.type}_reinforce`;
      try {
        const update =
          entry.type === 'semantic'
            ? (updateSemantic ??= prepareRetrievalUpdate(db, 'semantics'))
            : (updateProcedural ??= prepareRetrievalUpdate(db, 'procedures'));
        const reinforce = (): void => {
          update(reinforcedAt, entry.id);
        };
        if (profile) profile.measureSync(stage, reinforce);
        else reinforce();
      } catch (err) {
        recordPartialFailure(options, entry.type, stage, err);
      }
    }
    yield entry;
  }
}

export async function recall(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  query: string,
  options: RecallInternalOptions = {},
): Promise<RecallResults> {
  const results = [] as RecallResults;
  const errors: RecallError[] = [];
  for await (const entry of recallStream(db, embeddingProvider, query, {
    ...options,
    onPartialFailure: error => {
      errors.push(error);
      options.onPartialFailure?.(error);
    },
  })) {
    results.push(entry);
  }
  if (errors.length > 0) {
    results.partialFailure = true;
    results.errors = errors;
  }
  annotateGrounding(db, results);
  return results;
}

/**
 * Labels results whose checkable claims have stopped holding, and demotes
 * them. A memory that still asserts a deleted path outranking one that does
 * not is the failure this exists to prevent, so the penalty has to reach
 * score and not just the displayed confidence — otherwise the stale memory
 * keeps its position and only gains a caption nobody acts on.
 *
 * Runs as one batched lookup after collection rather than per candidate
 * during scoring: recall is a hot path and most memories carry no anchors
 * at all, so the common case must cost a single query returning nothing.
 * Failure here is swallowed deliberately — grounding is an annotation, and
 * losing it must never take a recall down with it.
 */
function annotateGrounding(db: Database, results: RecallResults): void {
  if (results.length === 0) return;
  try {
    const grounding = groundingForMemories(
      db,
      results.map(entry => entry.id),
    );
    if (grounding.size === 0) return;
    let demoted = false;
    for (const entry of results) {
      const state = grounding.get(entry.id);
      if (!state) continue;
      entry.grounding = state.state;
      if (state.state !== 'broken') continue;
      entry.groundingNote = describeBrokenGrounding(state);
      const modifier = groundingModifier(state.state);
      entry.confidence *= modifier;
      entry.score *= modifier;
      demoted = true;
    }
    if (demoted) {
      results.sort(compareResults);
    }
  } catch {
    // Annotation only. An unreadable anchors table leaves recall intact.
  }
}
