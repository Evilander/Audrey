/**
 * src/types.ts — Shared type definitions for the Audrey memory system.
 * All types are derived from the actual JS source — no behavioral changes.
 */

export type { default as Database } from './sqlite.js';

// ---------------------------------------------------------------------------
// Primitive union types
// ---------------------------------------------------------------------------

export type SourceType =
  'direct-observation' | 'told-by-user' | 'tool-result' | 'inference' | 'model-generated';

export type MemoryType = 'episodic' | 'semantic' | 'procedural';

export type MemoryState =
  'active' | 'disputed' | 'superseded' | 'context_dependent' | 'dormant' | 'rolled_back';

export type ContradictionState = 'open' | 'resolved' | 'context_dependent' | 'reopened';

export type ConsolidationStatus = 'running' | 'completed' | 'failed' | 'rolled_back';

export type CausalLinkType = 'causal' | 'correlational' | 'temporal';

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

export interface Affect {
  valence?: number;
  arousal?: number;
  label?: string;
}

export interface CausalParams {
  trigger?: string;
  consequence?: string;
}

/** What a redaction pass removed from content before it was persisted. */
export interface RedactionSummary {
  redacted: boolean;
  classes: string[];
  count: number;
}

export interface EncodeParams {
  content: string;
  source: SourceType;
  agent?: string;
  salience?: number;
  causal?: CausalParams;
  tags?: string[];
  supersedes?: string;
  context?: Record<string, string>;
  affect?: Affect;
  arousalWeight?: number;
  private?: boolean;
  waitForConsolidation?: boolean;
}

// ---------------------------------------------------------------------------
// Recall
// ---------------------------------------------------------------------------

export type PublicRetrievalMode = 'vector' | 'hybrid';
export type RetrievalMode = PublicRetrievalMode | 'keyword';

export interface RecallOptions {
  minConfidence?: number;
  types?: MemoryType[];
  limit?: number;
  includeProvenance?: boolean;
  includeDormant?: boolean;
  tags?: string[];
  sources?: string[];
  after?: string;
  before?: string;
  context?: Record<string, string>;
  mood?: Pick<Affect, 'valence' | 'arousal'>;
  confidenceConfig?: ConfidenceConfig;
  includePrivate?: boolean;
  retrieval?: RetrievalMode;
  scope?: 'shared' | 'agent';
  agent?: string;
}

export interface EpisodicProvenance {
  source: string;
  sourceReliability: number;
  createdAt: string;
  supersedes: string | null;
}

export interface SemanticProvenance {
  evidenceEpisodeIds: string[];
  evidenceCount: number;
  supportingCount: number;
  contradictingCount: number;
  consolidationCheckpoint: string | null;
}

export interface ProceduralProvenance {
  evidenceEpisodeIds: string[];
  successCount: number;
  failureCount: number;
  triggerConditions: string | null;
}

export interface RecallResult {
  id: string;
  content: string;
  type: MemoryType;
  confidence: number;
  /**
   * How closely the memory matches the query, from 0 to 1, by meaning and by
   * the query words it contains. Independent of confidence. 0 for every result
   * when the query is blank, because nothing can match it.
   */
  relevance: number;
  /** What results are ordered by: relevance, adjusted for context, mood and grounding. */
  score: number;
  source: string;
  agent?: string;
  createdAt: string;
  state?: MemoryState;
  contextMatch?: number;
  moodCongruence?: number;
  lexicalCoverage?: number;
  provenance?: EpisodicProvenance | SemanticProvenance | ProceduralProvenance;
  /**
   * Present only when the memory carries checkable claims about its project.
   * 'broken' means something it still asserts — a path, a package script —
   * has since stopped existing. Absent means unanchored, which is not the
   * same as verified, so an unanchored memory is never labelled either way.
   */
  grounding?: 'grounded' | 'broken';
  /** Plain statement of what a 'broken' memory still refers to. */
  groundingNote?: string;
  /**
   * Present on a consolidated memory whose evidence was nothing but recorded
   * tool failures. Its text came from command output, not from a person.
   */
  derivedFrom?: 'tool-failure';
}

export interface RecallError {
  type: MemoryType | 'vector' | 'fts';
  stage: string;
  message: string;
}

export interface RecallResults extends Array<RecallResult> {
  partialFailure?: boolean;
  errors?: RecallError[];
}

// ---------------------------------------------------------------------------
// Confidence
// ---------------------------------------------------------------------------

export interface ConfidenceWeights {
  source: number;
  evidence: number;
  recency: number;
  retrieval: number;
}

export interface HalfLives {
  episodic: number;
  semantic: number;
  procedural: number;
}

export type SourceReliabilityMap = Record<string, number>;

export interface ConfidenceConfig {
  weights?: ConfidenceWeights;
  halfLives?: HalfLives;
  sourceReliability?: SourceReliabilityMap;
  interferenceWeight?: number;
  contextWeight?: number;
  affectWeight?: number;
  /** Bonus applied when independent source types corroborate a memory. */
  sourceDiversityWeight?: number;
  retrievalContext?: Record<string, string>;
  retrievalMood?: Pick<Affect, 'valence' | 'arousal'>;
}

export interface ComputeConfidenceParams {
  sourceType: string;
  supportingCount: number;
  contradictingCount: number;
  ageDays: number;
  halfLifeDays: number;
  retrievalCount: number;
  daysSinceRetrieval: number;
  weights?: ConfidenceWeights;
  customSourceReliability?: SourceReliabilityMap;
  /** Count of distinct source types backing this memory; 0/1 means no corroboration. */
  sourceTypeDiversity?: number;
  sourceDiversityWeight?: number;
}

// ---------------------------------------------------------------------------
// Consolidation
// ---------------------------------------------------------------------------

export interface ExtractedPrinciple {
  content: string;
  type: 'semantic' | 'procedural';
  conditions?: Record<string, unknown>;
}

export interface ConsolidationResult {
  runId: string;
  episodesEvaluated: number;
  clustersFound: number;
  principlesExtracted: number;
  semanticsCreated?: number;
  proceduresCreated?: number;
  semanticsMerged?: number;
  proceduresMerged?: number;
  status?: string;
}

export interface ConsolidationOptions {
  similarityThreshold?: number;
  minClusterSize?: number;
  agent?: string;
  extractPrinciple?: (episodes: EpisodeRow[]) => Promise<ExtractedPrinciple> | ExtractedPrinciple;
  llmProvider?: LLMProvider;
  /** Cosine similarity above which a new principle merges into an existing memory instead of inserting. */
  mergeSimilarityThreshold?: number;
}

// ---------------------------------------------------------------------------
// Introspect
// ---------------------------------------------------------------------------

export interface ContradictionCounts {
  open: number;
  resolved: number;
  context_dependent: number;
  reopened: number;
}

export interface IntrospectResult {
  episodic: number;
  semantic: number;
  procedural: number;
  causalLinks: number;
  dormant: number;
  contradictions: ContradictionCounts;
  lastConsolidation: string | null;
  totalConsolidationRuns: number;
}

// ---------------------------------------------------------------------------
// Truth / Dream / Decay
// ---------------------------------------------------------------------------

export interface TruthResolution {
  resolution: 'a_wins' | 'b_wins' | 'context_dependent';
  conditions?: Record<string, unknown>;
  explanation: string;
}

export interface DreamResult {
  consolidation: ConsolidationResult;
  decay: DecayResult;
  stats: IntrospectResult;
}

export interface DecayResult {
  totalEvaluated: number;
  transitionedToDormant: number;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// Greeting / Reflect
// ---------------------------------------------------------------------------

export interface GreetingOptions {
  context?: string;
  recentLimit?: number;
  principleLimit?: number;
  identityLimit?: number;
  scope?: 'agent' | 'shared';
  agent?: string;
  /** Keep only the agent's memories that belong to this project. */
  projectNamespace?: string;
  /** Set false to leave private memories out. Defaults to true. */
  includePrivate?: boolean;
}

export interface GreetingResult {
  recent: Array<{
    id: string;
    content: string;
    source: string;
    tags: string | null;
    salience: number;
    created_at: string;
  }>;
  principles: Array<{
    id: string;
    content: string;
    salience: number;
    created_at: string;
  }>;
  mood: {
    valence: number;
    arousal: number;
    samples: number;
  };
  unresolved: Array<{
    id: string;
    content: string;
    tags: string | null;
    salience: number;
    created_at: string;
  }>;
  identity: Array<{
    id: string;
    content: string;
    tags: string | null;
    salience: number;
    created_at: string;
  }>;
  contextual?: RecallResult[];
}

export interface ReflectMemory {
  content: string;
  source: SourceType;
  salience?: number;
  tags?: string[];
  private?: boolean;
  affect?: Affect;
}

export interface ReflectResult {
  encoded: number;
  memories: ReflectMemory[];
  skipped?: string;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface EmbeddingConfig {
  provider: 'mock' | 'openai' | 'local' | 'gemini';
  dimensions?: number;
  apiKey?: string;
  model?: string;
  device?: string;
  batchSize?: number;
  timeout?: number;
  pipelineFactory?:
    ((task: string, model: string, options?: Record<string, unknown>) => Promise<unknown>) | null;
}

export interface LLMConfig {
  provider: 'mock' | 'anthropic' | 'openai' | 'chatgpt';
  apiKey?: string;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  authDir?: string;
  chatgptAccount?: string;
  maxTokens?: number;
  timeout?: number;
  responses?: Record<string, unknown>;
}

export interface InterferenceConfig {
  enabled?: boolean;
  k?: number;
  threshold?: number;
  weight?: number;
}

export interface ContextConfig {
  enabled?: boolean;
  weight?: number;
}

export interface ResonanceConfig {
  enabled?: boolean;
  k?: number;
  threshold?: number;
  affectThreshold?: number;
}

export interface AffectConfig {
  enabled?: boolean;
  weight?: number;
  arousalWeight?: number;
  resonance?: ResonanceConfig;
}

export interface AudreyConfig {
  /** Preserve operator-managed permissions for an intentionally shared store. */
  sharedStore?: boolean;
  dataDir?: string;
  agent?: string;
  embedding?: EmbeddingConfig;
  llm?: LLMConfig;
  confidence?: Partial<ConfidenceConfig>;
  consolidation?: {
    minEpisodes?: number;
    similarityThreshold?: number;
  };
  decay?: {
    dormantThreshold?: number;
    halfLives?: Partial<HalfLives>;
  };
  interference?: InterferenceConfig;
  context?: ContextConfig;
  affect?: AffectConfig;
  autoReflect?: boolean;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface EmbeddingProvider {
  dimensions: number;
  modelName: string;
  modelVersion: string;
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
  vectorToBuffer(vector: number[]): Buffer;
  bufferToVector(buffer: Buffer): number[];
  ready?(): Promise<void>;
  _actualDevice?: string | null;
  device?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMCompletionResult {
  content: string;
}

export interface LLMCompletionOptions {
  maxTokens?: number;
}

export interface LLMProvider {
  modelName: string;
  modelVersion: string;
  complete(messages: ChatMessage[], options?: LLMCompletionOptions): Promise<LLMCompletionResult>;
  json(messages: ChatMessage[], options?: LLMCompletionOptions): Promise<unknown>;
  chat?(prompt: string): Promise<string>;
}

// ---------------------------------------------------------------------------
// Database Row Types
// ---------------------------------------------------------------------------

export interface EpisodeRow {
  id: string;
  content: string;
  embedding: Buffer | null;
  source: string;
  agent: string;
  source_reliability: number;
  salience: number;
  context: string; // JSON string
  affect: string; // JSON string
  tags: string | null; // JSON string or null
  causal_trigger: string | null;
  causal_consequence: string | null;
  created_at: string;
  embedding_model: string | null;
  embedding_version: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  consolidated: number; // 0 | 1
  private: number; // 0 | 1
}

export interface SemanticRow {
  id: string;
  content: string;
  agent: string;
  embedding: Buffer | null;
  state: MemoryState;
  conditions: string | null; // JSON string
  evidence_episode_ids: string | null; // JSON string
  evidence_count: number;
  supporting_count: number;
  contradicting_count: number;
  source_type_diversity: number;
  consolidation_checkpoint: string | null;
  embedding_model: string | null;
  embedding_version: string | null;
  consolidation_model: string | null;
  consolidation_prompt_hash: string | null;
  created_at: string;
  last_reinforced_at: string | null;
  retrieval_count: number;
  challenge_count: number;
  interference_count: number;
  salience: number;
  private: number;
  derived_from: string | null;
}

export interface ProceduralRow {
  id: string;
  content: string;
  agent: string;
  embedding: Buffer | null;
  state: MemoryState;
  trigger_conditions: string | null; // JSON string
  evidence_episode_ids: string | null; // JSON string
  success_count: number;
  failure_count: number;
  embedding_model: string | null;
  embedding_version: string | null;
  created_at: string;
  last_reinforced_at: string | null;
  retrieval_count: number;
  interference_count: number;
  salience: number;
  private: number;
  derived_from: string | null;
}

export interface CausalLinkRow {
  id: string;
  cause_id: string;
  effect_id: string;
  link_type: CausalLinkType;
  mechanism: string | null;
  confidence: number | null;
  evidence_count: number;
  created_at: string;
}

export interface ContradictionRow {
  id: string;
  claim_a_id: string;
  claim_b_id: string;
  claim_a_type: string;
  claim_b_type: string;
  state: ContradictionState;
  resolution: string | null; // JSON string
  resolved_at: string | null;
  reopened_at: string | null;
  reopen_evidence_id: string | null;
  created_at: string;
}

export interface ConsolidationRunRow {
  id: string;
  checkpoint_cursor: string | null;
  input_episode_ids: string; // JSON string
  output_memory_ids: string; // JSON string
  confidence_deltas: string | null; // JSON string
  rollback_data?: string | null; // JSON undo journal
  consolidation_model: string | null;
  consolidation_prompt_hash: string | null;
  started_at: string;
  completed_at: string | null;
  status: ConsolidationStatus;
}

export interface ConsolidationMetricRow {
  id: string;
  run_id: string;
  min_cluster_size: number;
  similarity_threshold: number;
  episodes_evaluated: number;
  clusters_found: number;
  principles_extracted: number;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Result Types
// ---------------------------------------------------------------------------

export interface MemoryStatusResult {
  episodes: number;
  vec_episodes: number;
  semantics: number;
  vec_semantics: number;
  procedures: number;
  vec_procedures: number;
  searchable_episodes: number;
  searchable_semantics: number;
  searchable_procedures: number;
  dimensions: number | null;
  schema_version: number;
  device: string | null;
  healthy: boolean;
  reembed_recommended: boolean;
  pending_consolidation_count: number;
  embedding_warm: boolean;
  warmup_duration_ms: number | null;
  default_retrieval_mode: PublicRetrievalMode;
  recall_degraded?: boolean;
  last_recall_check_at?: string | null;
  last_recall_errors?: RecallError[];
}

export interface ForgetResult {
  id: string;
  type: MemoryType;
  purged: boolean;
  /** Derived rows purged because a purged episode was part of their evidence (purge only). */
  cascadedSemantics?: number;
  cascadedProcedures?: number;
  /**
   * Episodes that went too: those that state a consolidated memory in the same
   * words, and on a purge the hidden copies and earlier versions of the text.
   */
  cascadedEpisodes?: number;
  /**
   * Consolidated memories that a forget hid as well, because an episode they
   * were built from was forgotten. The first 20.
   */
  retired?: string[];
  /**
   * Sources of a consolidated memory that were left, because none holds it or a
   * whole sentence of it. They may say the same in other words. The first 20.
   */
  keptSources?: string[];
  /**
   * Memories of the same agent that still hold this text, such as the same
   * error from another command. After a forget only those that can still show
   * it. The first 20, absent when there are none.
   */
  alsoHeldBy?: string[];
  /**
   * Memories of the same agent that may hold some of it: they have a clause, a
   * number or a code in common, or are a source with a run of the same words.
   * The first 20, kept sources first.
   */
  mayAlsoHold?: string[];
  /** How many memories of other agents still hold this text. */
  heldByOtherAgents?: number;
  /** Rule files that promotion wrote from what was deleted. They are not removed. */
  promotedFiles?: string[];
}

/** One entry in the deletion log. It never holds any of the deleted text. */
export interface MemoryDeletion {
  id: string;
  memory_id: string;
  memory_type: MemoryType;
  agent: string;
  /** 'forget' hides a memory and keeps its row; 'purge' deletes it. */
  kind: 'forget' | 'purge';
  /** The episode whose deletion took this derived memory with it, if any. */
  cause_id: string | null;
  /** Events whose copy of the memory's text was removed. */
  events_cleared: number;
  deleted_at: string;
}

export interface PurgeResult {
  episodes: number;
  semantics: number;
  procedures: number;
}

export interface ReembedCounts {
  episodes: number;
  semantics: number;
  procedures: number;
}
