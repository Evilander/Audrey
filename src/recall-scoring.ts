import type {
  ConfidenceConfig,
  EpisodeRow,
  SemanticRow,
  ProceduralRow,
  RecallResult,
} from './types.js';
import {
  computeConfidence,
  DEFAULT_HALF_LIVES,
  salienceModifier,
  sourceReliability,
} from './confidence.js';
import { interferenceModifier } from './interference.js';
import { contextMatchRatio, contextModifier } from './context.js';
import { moodCongruenceModifier, affectSimilarity } from './affect.js';
import { isAutopilotFailureEpisode } from './trust.js';
import { daysBetween, safeJsonParse } from './utils.js';

type ProceduralConfidenceRow = ProceduralRow & { source_type_diversity?: number };

export interface RecallScoringOptions {
  now?: Date;
  confidenceConfig?: Partial<ConfidenceConfig>;
  includeProvenance?: boolean;
}

/**
 * Sets what a result is ordered by: its relevance, raised when the memory was
 * recorded in the context or mood the caller asked for. Confidence is left out
 * on purpose. It says how far to trust a memory, not whether the memory
 * answers the query.
 */
export function withRelevance(
  entry: RecallResult,
  relevance: number,
  confidenceConfig: Partial<ConfidenceConfig> = {},
): RecallResult {
  const context = 1 + (confidenceConfig.contextWeight ?? 0.3) * (entry.contextMatch ?? 0);
  const mood = 1 + (confidenceConfig.affectWeight ?? 0.2) * (entry.moodCongruence ?? 0);
  return { ...entry, relevance, score: relevance * context * mood };
}

/** Best score first. Confidence decides only between equal scores, then the id. */
export function compareResults(a: RecallResult, b: RecallResult): number {
  return (
    b.score - a.score || b.confidence - a.confidence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

function relevanceOf(similarity: number): number {
  return Math.max(0, Math.min(1, similarity));
}

/**
 * Text drawn from failing commands is worth no more than the tool output it
 * came from. Salience and retrieval would otherwise carry it to 1.00, above
 * what the owner stated, for having been summarised and looked up often.
 */
function capDerivedConfidence(
  confidence: number,
  derivedFrom: string | null | undefined,
  confidenceConfig: Partial<ConfidenceConfig>,
): number {
  const ceiling = derivedFrom
    ? sourceReliability('tool-result', confidenceConfig.sourceReliability)
    : 1;
  return Math.max(0, Math.min(ceiling, confidence));
}

function computeEpisodicConfidence(
  ep: EpisodeRow,
  now: Date,
  confidenceConfig: Partial<ConfidenceConfig> = {},
): number {
  const ageDays = daysBetween(ep.created_at, now);
  const halfLives = confidenceConfig.halfLives || DEFAULT_HALF_LIVES;
  let confidence = computeConfidence({
    sourceType: ep.source,
    supportingCount: 1,
    contradictingCount: 0,
    ageDays,
    halfLifeDays: halfLives.episodic ?? DEFAULT_HALF_LIVES.episodic,
    retrievalCount: 0,
    daysSinceRetrieval: ageDays,
    weights: confidenceConfig.weights,
    customSourceReliability: confidenceConfig.sourceReliability,
  });
  confidence *= salienceModifier(ep.salience);
  return Math.max(0, Math.min(1, confidence));
}

function computeSemanticConfidence(
  sem: SemanticRow,
  now: Date,
  confidenceConfig: Partial<ConfidenceConfig> = {},
): number {
  const ageDays = daysBetween(sem.created_at, now);
  const daysSinceRetrieval = sem.last_reinforced_at
    ? daysBetween(sem.last_reinforced_at, now)
    : ageDays;
  const halfLives = confidenceConfig.halfLives || DEFAULT_HALF_LIVES;
  let confidence = computeConfidence({
    sourceType: 'tool-result',
    supportingCount: sem.supporting_count || 0,
    contradictingCount: sem.contradicting_count || 0,
    ageDays,
    halfLifeDays: halfLives.semantic ?? DEFAULT_HALF_LIVES.semantic,
    retrievalCount: sem.retrieval_count || 0,
    daysSinceRetrieval,
    weights: confidenceConfig.weights,
    customSourceReliability: confidenceConfig.sourceReliability,
    sourceTypeDiversity: sem.source_type_diversity,
    sourceDiversityWeight: confidenceConfig.sourceDiversityWeight,
  });
  confidence *= interferenceModifier(
    sem.interference_count || 0,
    confidenceConfig.interferenceWeight,
  );
  confidence *= salienceModifier(sem.salience);
  return capDerivedConfidence(confidence, sem.derived_from, confidenceConfig);
}

function computeProceduralConfidence(
  proc: ProceduralConfidenceRow,
  now: Date,
  confidenceConfig: Partial<ConfidenceConfig> = {},
): number {
  const ageDays = daysBetween(proc.created_at, now);
  const daysSinceRetrieval = proc.last_reinforced_at
    ? daysBetween(proc.last_reinforced_at, now)
    : ageDays;
  const halfLives = confidenceConfig.halfLives || DEFAULT_HALF_LIVES;
  let confidence = computeConfidence({
    sourceType: 'tool-result',
    supportingCount: proc.success_count || 0,
    contradictingCount: proc.failure_count || 0,
    ageDays,
    halfLifeDays: halfLives.procedural ?? DEFAULT_HALF_LIVES.procedural,
    retrievalCount: proc.retrieval_count || 0,
    daysSinceRetrieval,
    weights: confidenceConfig.weights,
    customSourceReliability: confidenceConfig.sourceReliability,
    sourceTypeDiversity: proc.source_type_diversity,
    sourceDiversityWeight: confidenceConfig.sourceDiversityWeight,
  });
  confidence *= interferenceModifier(
    proc.interference_count || 0,
    confidenceConfig.interferenceWeight,
  );
  confidence *= salienceModifier(proc.salience);
  return capDerivedConfidence(confidence, proc.derived_from, confidenceConfig);
}

function buildEpisodicEntry(
  ep: EpisodeRow,
  confidence: number,
  includeProvenance: boolean,
  contextMatch?: number,
  moodCongruence?: number,
): RecallResult {
  const entry: RecallResult = {
    id: ep.id,
    content: ep.content,
    type: 'episodic',
    confidence,
    relevance: 0,
    score: 0,
    source: ep.source,
    agent: ep.agent ?? 'default',
    createdAt: ep.created_at,
  };
  if (contextMatch !== undefined) {
    entry.contextMatch = contextMatch;
  }
  if (moodCongruence !== undefined) {
    entry.moodCongruence = moodCongruence;
  }
  if (includeProvenance) {
    entry.provenance = {
      source: ep.source,
      sourceReliability: ep.source_reliability,
      createdAt: ep.created_at,
      supersedes: ep.supersedes || null,
    };
  }
  return entry;
}

function buildSemanticEntry(
  sem: SemanticRow,
  confidence: number,
  includeProvenance: boolean,
): RecallResult {
  const entry: RecallResult = {
    id: sem.id,
    content: sem.content,
    type: 'semantic',
    confidence,
    relevance: 0,
    score: 0,
    source: 'consolidation',
    agent: sem.agent ?? 'default',
    state: sem.state,
    createdAt: sem.created_at,
    ...(sem.derived_from === 'tool-failure' ? { derivedFrom: sem.derived_from } : {}),
  };
  if (includeProvenance) {
    entry.provenance = {
      evidenceEpisodeIds: safeJsonParse<string[]>(sem.evidence_episode_ids, []),
      evidenceCount: sem.evidence_count || 0,
      supportingCount: sem.supporting_count || 0,
      contradictingCount: sem.contradicting_count || 0,
      consolidationCheckpoint: sem.consolidation_checkpoint || null,
    };
  }
  return entry;
}

function buildProceduralEntry(
  proc: ProceduralConfidenceRow,
  confidence: number,
  includeProvenance: boolean,
): RecallResult {
  const entry: RecallResult = {
    id: proc.id,
    content: proc.content,
    type: 'procedural',
    confidence,
    relevance: 0,
    score: 0,
    source: 'consolidation',
    agent: proc.agent ?? 'default',
    state: proc.state,
    createdAt: proc.created_at,
    ...(proc.derived_from === 'tool-failure' ? { derivedFrom: proc.derived_from } : {}),
  };
  if (includeProvenance) {
    entry.provenance = {
      evidenceEpisodeIds: safeJsonParse<string[]>(proc.evidence_episode_ids, []),
      successCount: proc.success_count || 0,
      failureCount: proc.failure_count || 0,
      triggerConditions: proc.trigger_conditions || null,
    };
  }
  return entry;
}

export function scoreEpisodicRow(
  row: EpisodeRow,
  similarity: number,
  { now = new Date(), confidenceConfig = {}, includeProvenance = false }: RecallScoringOptions = {},
): RecallResult {
  let confidence = computeEpisodicConfidence(row, now, confidenceConfig);

  let ctxMatch: number | undefined;
  // Autopilot stamps every failure it records with the host and project it ran
  // in, so on those rows a context match says where they were captured and
  // nothing about what they are worth here.
  if (
    confidenceConfig?.retrievalContext &&
    !isAutopilotFailureEpisode(row.source, safeJsonParse<string[]>(row.tags, []))
  ) {
    const encodingCtx = safeJsonParse<Record<string, string>>(row.context, {});
    ctxMatch = contextMatchRatio(encodingCtx, confidenceConfig.retrievalContext);
    confidence *= contextModifier(
      encodingCtx,
      confidenceConfig.retrievalContext,
      confidenceConfig.contextWeight,
    );
    confidence = Math.max(0, Math.min(1, confidence));
  }

  let moodMatch: number | undefined;
  if (confidenceConfig?.retrievalMood) {
    const encodingAffect = safeJsonParse<{ valence?: number; arousal?: number }>(row.affect, {});
    moodMatch = affectSimilarity(encodingAffect, confidenceConfig.retrievalMood);
    confidence *= moodCongruenceModifier(
      encodingAffect,
      confidenceConfig.retrievalMood,
      confidenceConfig.affectWeight,
    );
    confidence = Math.max(0, Math.min(1, confidence));
  }

  return withRelevance(
    buildEpisodicEntry(row, confidence, includeProvenance, ctxMatch, moodMatch),
    relevanceOf(similarity),
    confidenceConfig,
  );
}

export function scoreSemanticRow(
  row: SemanticRow,
  similarity: number,
  { now = new Date(), confidenceConfig = {}, includeProvenance = false }: RecallScoringOptions = {},
): RecallResult {
  const confidence = computeSemanticConfidence(row, now, confidenceConfig);
  return withRelevance(
    buildSemanticEntry(row, confidence, includeProvenance),
    relevanceOf(similarity),
  );
}

export function scoreProceduralRow(
  row: ProceduralConfidenceRow,
  similarity: number,
  { now = new Date(), confidenceConfig = {}, includeProvenance = false }: RecallScoringOptions = {},
): RecallResult {
  const confidence = computeProceduralConfidence(row, now, confidenceConfig);
  return withRelevance(
    buildProceduralEntry(row, confidence, includeProvenance),
    relevanceOf(similarity),
  );
}
