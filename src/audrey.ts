import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import Database from './sqlite.js';
import type {
  AudreyConfig,
  ConfidenceConfig,
  ConsolidationOptions,
  ConsolidationResult,
  DecayResult,
  DreamResult,
  EmbeddingProvider,
  EncodeParams,
  ForgetResult,
  GreetingOptions,
  GreetingResult,
  HalfLives,
  IntrospectResult,
  LLMProvider,
  MemoryDeletion,
  MemoryStatusResult,
  PublicRetrievalMode,
  PurgeResult,
  RecallOptions,
  RecallError,
  RecallResult,
  RecallResults,
  RedactionSummary,
  ReflectMemory,
  ReflectResult,
  TruthResolution,
  ConsolidationRunRow,
  Affect,
} from './types.js';
import { createDatabase, closeDatabase, vectorIndexStatus } from './db.js';
import { createEmbeddingProvider } from './embedding.js';
import { createLLMProvider } from './llm.js';
import { encodeOne, encodeEpisodeBatch, type EncodedEpisode } from './encode.js';
import { redact } from './redact.js';
import { recall as recallFn, recallStream as recallStreamFn } from './recall.js';
import { validateMemory } from './validate.js';
import { runConsolidation } from './consolidate.js';
import { applyDecay } from './decay.js';
import { rollbackConsolidation, getConsolidationHistory } from './rollback.js';
import {
  forgetMemory,
  forgetByQuery as forgetByQueryFn,
  purgeMemories,
  deletionLog,
  retireReadOnlyProbeFailures,
} from './forget.js';
import { applyFeedback, type MemoryValidateInput, type MemoryValidateResult } from './feedback.js';
import { buildImpactReport, type ImpactReport } from './impact.js';
import { introspect as introspectFn } from './introspect.js';
import { buildReflectionPrompt } from './prompts.js';
import { resolveContradiction } from './truth.js';
import { exportMemories } from './export.js';
import { importMemories, isDatabaseEmpty } from './import.js';
import { suggestConsolidationParams as suggestParamsFn } from './adaptive.js';
import { reembedAll } from './migrate.js';
import { applyInterference } from './interference.js';
import { detectResonance } from './affect.js';
import { observeTool, type ObserveToolInput, type ObserveToolResult } from './tool-trace.js';
import {
  listEvents,
  countEvents,
  recentFailures,
  type EventQuery,
  type FailurePattern,
  type MemoryEvent,
} from './events.js';
import { buildCapsule, type CapsuleOptions, type MemoryCapsule } from './capsule.js';
import { buildPreflight, type MemoryPreflight, type PreflightOptions } from './preflight.js';
import { buildReflexReport, type MemoryReflexReport, type ReflexOptions } from './reflexes.js';
import {
  beforeAction as guardBeforeAction,
  afterAction as guardAfterAction,
  type GuardBeforeOptions,
  type GuardDecision,
  type GuardAfterInput,
  type GuardOutcome,
} from './controller.js';
import {
  findPromotionCandidates,
  type FindCandidatesOptions,
  type PromotionCandidate,
  type PromotionTarget,
} from './promote.js';
import {
  renderAllRules,
  legacyClaudeRuleRelativePath,
  claudeRuleHasProvenance,
  type RuleDoc,
} from './rules-compiler.js';
import { insertEvent, recordPromotion } from './events.js';
import { requireAgent, resolveMemoryScope, isContainedIn } from './utils.js';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  lstatSync,
  openSync,
  closeSync,
  fsyncSync,
  linkSync,
  rmSync,
} from 'node:fs';
import { dirname, join, resolve as pathResolve, delimiter as pathDelimiter } from 'node:path';
import { ProfileRecorder, type ProfileDiagnostics } from './profile.js';
import { performance } from 'node:perf_hooks';
import {
  recordAnchors,
  verifyAnchors,
  type GroundingReport,
  type VerifyAnchorsOptions,
} from './grounding.js';
import { absoluteDirectory, checkoutRoot, projectNamespace } from './project.js';
import { memoryIdBelongsToProject, placeCallerMemory } from './project-memory.js';

export type ValidateErrorCode =
  'PREFLIGHT_NOT_FOUND' | 'PREFLIGHT_WRONG_TYPE' | 'LINEAGE_REJECTED' | 'ACTION_KEY_MISMATCH';

/**
 * Thrown by `Audrey.validate()` when a structural lineage check fails. Carries a
 * stable `code` so HTTP and MCP callers can branch on the failure type without
 * pattern-matching on the message string.
 */
export class ValidateLineageError extends Error {
  readonly code: ValidateErrorCode;
  constructor(code: ValidateErrorCode, message: string) {
    super(message);
    this.name = 'ValidateLineageError';
    this.code = code;
  }
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

interface StatusRow {
  status: string;
}

interface AffectRow {
  id: string;
  affect: string;
}

interface EncodedEmbedding {
  vector?: number[];
  buffer?: Buffer;
}

/** Create and fill a file only if it does not exist; false when it already does. */
function writeExclusively(path: string, body: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeFileSync(fd, body, 'utf8');
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  closeSync(fd);
  return true;
}

const REFLECTION_SOURCES = new Set<EncodeParams['source']>([
  'direct-observation',
  'told-by-user',
  'inference',
]);

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function boundedNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(min, Math.min(max, value));
}

function normalizeReflectionAffect(raw: unknown): Affect | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const valence = boundedNumber(record.valence, -1, 1);
  const arousal = boundedNumber(record.arousal, 0, 1);
  if (valence === undefined && arousal === undefined) return undefined;
  const affect: Affect = {};
  if (valence !== undefined) affect.valence = valence;
  if (arousal !== undefined) affect.arousal = arousal;
  const label = boundedString(record.label, 64);
  if (label) affect.label = label;
  return affect;
}

function normalizeReflectionMemory(raw: unknown): ReflectMemory | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const content = boundedString(record.content, 5000);
  if (!content) return null;
  const source = record.source;
  if (typeof source !== 'string' || !REFLECTION_SOURCES.has(source as EncodeParams['source'])) {
    return null;
  }

  const memory: ReflectMemory = {
    content,
    source: source as EncodeParams['source'],
  };
  const salience = boundedNumber(record.salience, 0, 1);
  if (salience !== undefined) memory.salience = salience;
  if (Array.isArray(record.tags)) {
    const tags = record.tags
      .map(tag => boundedString(tag, 64))
      .filter((tag): tag is string => Boolean(tag))
      .slice(0, 20);
    if (tags.length > 0) memory.tags = tags;
  }
  if (typeof record.private === 'boolean') memory.private = record.private;
  const affect = normalizeReflectionAffect(record.affect);
  if (affect) memory.affect = affect;
  return memory;
}

function messagesToLegacyPrompt(messages: Array<{ role: string; content: string }>): string {
  return messages.map(message => `${message.role.toUpperCase()}:\n${message.content}`).join('\n\n');
}

export interface PostEncodeQueueDrainResult {
  drained: boolean;
  pendingIds: string[];
  pendingWrites?: number;
  autoConsolidationPending?: boolean;
}

export interface PostEncodeQueueEvent {
  episodeId: string;
  queued_ms: number;
  processing_ms: number;
  total_ms: number;
  pending_consolidation_count: number;
}

interface GreetingEpisodeRow {
  id: string;
  content: string;
  source: string;
  tags: string | null;
  salience: number;
  created_at: string;
}

interface GreetingPrincipleRow {
  id: string;
  content: string;
  salience: number;
  created_at: string;
}

interface GreetingIdentityRow {
  id: string;
  content: string;
  tags: string | null;
  salience: number;
  created_at: string;
}

interface GreetingUnresolvedRow {
  id: string;
  content: string;
  tags: string | null;
  salience: number;
  created_at: string;
}

export class Audrey extends EventEmitter {
  agent: string;
  dataDir: string;
  embeddingProvider: EmbeddingProvider;
  db: Database;
  llmProvider: LLMProvider | null;
  confidenceConfig: ConfidenceConfig;
  consolidationConfig: { minEpisodes: number; similarityThreshold: number };
  decayConfig: { dormantThreshold: number };
  interferenceConfig: { enabled: boolean; k: number; threshold: number; weight: number };
  contextConfig: { enabled: boolean; weight: number };
  affectConfig: {
    enabled: boolean;
    weight: number;
    arousalWeight: number;
    resonance: { enabled: boolean; k: number; threshold: number; affectThreshold: number };
  };
  defaultRetrievalMode: PublicRetrievalMode;
  autoReflect: boolean;

  private _migrationPending: boolean;
  private _migrationPromise: Promise<void> | null = null;
  private _autoConsolidateTimer: ReturnType<typeof setInterval> | null;
  private _autoConsolidation: Promise<unknown> | null = null;
  private readonly _pendingWrites = new Set<Promise<unknown>>();
  private _closing: Promise<PostEncodeQueueDrainResult | undefined> | null = null;
  private _closed: boolean;
  private _postEncodeQueue: Promise<void>;
  private _pendingPostEncodeIds: Set<string>;
  private _embeddingWarm: boolean;
  private _embeddingWarmupPromise: Promise<void> | null;
  private _warmupDurationMs: number | null;
  private _lastRecallCheckAt: string | null;
  private _lastRecallErrors: RecallError[];

  constructor({
    dataDir = './audrey-data',
    sharedStore,
    agent = 'default',
    embedding = { provider: 'mock', dimensions: 64 },
    llm,
    confidence = {},
    consolidation = {},
    decay = {},
    interference = {},
    context = {},
    affect = {},
    autoReflect = false,
  }: AudreyConfig = {}) {
    super();

    const dormantThreshold = decay.dormantThreshold ?? 0.1;
    if (!Number.isFinite(dormantThreshold) || dormantThreshold < 0 || dormantThreshold > 1) {
      throw new Error(`dormantThreshold must be between 0 and 1, got: ${dormantThreshold}`);
    }

    const minEpisodes = consolidation.minEpisodes ?? 3;
    if (!Number.isInteger(minEpisodes) || minEpisodes < 1) {
      throw new Error(`minEpisodes must be a positive integer, got: ${minEpisodes}`);
    }

    const similarityThreshold = consolidation.similarityThreshold ?? 0.8;
    if (
      !Number.isFinite(similarityThreshold) ||
      similarityThreshold < 0 ||
      similarityThreshold > 1
    ) {
      throw new Error('consolidation similarityThreshold must be between 0 and 1');
    }
    this.agent = requireAgent(agent);
    this.dataDir = dataDir;
    this.embeddingProvider = createEmbeddingProvider(embedding);
    const { db, migrated } = createDatabase(dataDir, {
      dimensions: this.embeddingProvider.dimensions,
      deferDimensionChange: true,
      sharedStore,
    });
    this.db = db;
    this._migrationPending = migrated;
    // Runs once per store and then only costs a config lookup. Best-effort:
    // a store that cannot be cleaned still opens, since every hook process
    // passes through here and none of them may fail on housekeeping.
    try {
      const retired = retireReadOnlyProbeFailures(db);
      if (retired > 0) {
        console.error(`[audrey] retired ${retired} read-only probe failure records`);
      }
    } catch (error) {
      console.error(
        `[audrey] read-only probe cleanup skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.llmProvider = llm ? createLLMProvider(llm) : null;
    this.confidenceConfig = {
      weights: confidence.weights,
      halfLives: confidence.halfLives,
      sourceReliability: confidence.sourceReliability,
      interferenceWeight: interference.weight ?? 0.1,
      contextWeight: context.weight ?? 0.3,
      affectWeight: affect.weight ?? 0.2,
    };
    this.consolidationConfig = { minEpisodes, similarityThreshold };
    this.decayConfig = { dormantThreshold };
    this._autoConsolidateTimer = null;
    this._closed = false;
    this.interferenceConfig = {
      enabled: interference.enabled ?? true,
      k: interference.k ?? 5,
      threshold: interference.threshold ?? 0.6,
      weight: interference.weight ?? 0.1,
    };
    this.contextConfig = {
      enabled: context.enabled ?? true,
      weight: context.weight ?? 0.3,
    };
    this.affectConfig = {
      enabled: affect.enabled ?? true,
      weight: affect.weight ?? 0.2,
      arousalWeight: affect.arousalWeight ?? 0.3,
      resonance: {
        enabled: affect.resonance?.enabled ?? true,
        k: affect.resonance?.k ?? 5,
        threshold: affect.resonance?.threshold ?? 0.5,
        affectThreshold: affect.resonance?.affectThreshold ?? 0.6,
      },
    };
    this.defaultRetrievalMode = 'hybrid';
    this.autoReflect = autoReflect;
    this._postEncodeQueue = Promise.resolve();
    this._pendingPostEncodeIds = new Set();
    this._embeddingWarm = false;
    this._embeddingWarmupPromise = null;
    this._warmupDurationMs = null;
    this._lastRecallCheckAt = null;
    this._lastRecallErrors = [];
  }

  async _ensureMigrated(): Promise<void> {
    if (!this._migrationPending) return;
    this._migrationPromise ??= reembedAll(this.db, this.embeddingProvider, {
      dropAndRecreate: true,
    })
      .then(counts => {
        this._migrationPending = false;
        this.emit('migration', counts);
      })
      .finally(() => {
        this._migrationPromise = null;
      });
    await this._migrationPromise;
  }

  startEmbeddingWarmup(text = 'warmup'): Promise<void> {
    if (this._embeddingWarm) return Promise.resolve();
    if (this._embeddingWarmupPromise) return this._embeddingWarmupPromise;

    const startedAt = performance.now();
    this._embeddingWarmupPromise = (async () => {
      if (typeof this.embeddingProvider.ready === 'function') {
        await this.embeddingProvider.ready();
      }
      await this.embeddingProvider.embed(text);
      this._embeddingWarm = true;
    })()
      .catch(err => {
        this._reportError(err, 'warmup');
        throw err;
      })
      .finally(() => {
        this._embeddingWarmupPromise = null;
        this._warmupDurationMs = roundMs(performance.now() - startedAt);
      });
    return this._embeddingWarmupPromise;
  }

  async _waitForEmbeddingWarmup(
    profile?: ProfileRecorder,
    spanName = 'embedding.wait_for_warmup',
  ): Promise<void> {
    if (!this._embeddingWarmupPromise || this._embeddingWarm) return;
    const wait = async (): Promise<void> => {
      try {
        await this._embeddingWarmupPromise;
      } catch {
        // Warmup failure should not poison the foreground call; the foreground
        // embed path will surface provider errors if the provider is truly broken.
      }
    };
    if (profile) await profile.measure(spanName, wait);
    else await wait();
  }

  async _validateEncodedMemory(
    id: string,
    params: EncodeParams,
    embedding?: EncodedEmbedding,
  ): Promise<void> {
    const validation = await validateMemory(
      this.db,
      this.embeddingProvider,
      { ...params, id },
      {
        llmProvider: this.llmProvider,
        embeddingVector: embedding?.vector,
        embeddingBuffer: embedding?.buffer,
        requireStoredEpisode: true,
      },
    );
    if (validation.action === 'reinforced') {
      this.emit('reinforcement', {
        episodeId: id,
        targetId: validation.semanticId,
        similarity: validation.similarity,
      });
    } else if (validation.action === 'contradiction') {
      this.emit('contradiction', {
        episodeId: id,
        contradictionId: validation.contradictionId,
        semanticId: validation.semanticId,
        similarity: validation.similarity,
        resolution: validation.resolution,
      });
    }
  }

  async _runPostEncodeStage(name: string, run: () => Promise<void>): Promise<void> {
    if (this._closed) return;
    try {
      await run();
    } catch (err) {
      this._reportError(
        Object.assign(err instanceof Error ? err : new Error(String(err)), {
          stage: name,
        }),
      );
    }
  }

  async _runPostEncode(
    id: string,
    params: EncodeParams,
    embedding: EncodedEmbedding,
  ): Promise<void> {
    // An encode listener or another connection may have already forgotten
    // this row while it was waiting behind earlier background work.
    if (
      this._closed ||
      !this.db.prepare('SELECT 1 FROM episodes WHERE id = ? AND superseded_by IS NULL').get(id)
    )
      return;
    if (this.interferenceConfig.enabled) {
      await this._runPostEncodeStage('interference', async () => {
        const affected = await applyInterference(
          this.db,
          this.embeddingProvider,
          id,
          params,
          this.interferenceConfig,
          embedding,
        );
        if (affected.length > 0) {
          this.emit('interference', { episodeId: id, affected });
        }
      });
    }

    if (
      this.affectConfig.enabled &&
      this.affectConfig.resonance.enabled &&
      params.affect?.valence !== undefined
    ) {
      await this._runPostEncodeStage('resonance', async () => {
        const echoes = await detectResonance(
          this.db,
          this.embeddingProvider,
          id,
          params,
          this.affectConfig.resonance,
          embedding,
        );
        if (echoes.length > 0) {
          this.emit('resonance', { episodeId: id, affect: params.affect, echoes });
        }
      });
    }

    await this._runPostEncodeStage('grounding', async () => {
      const cwd =
        typeof params.context?.['cwd'] === 'string' ? params.context['cwd'] : process.cwd();
      recordAnchors(this.db, {
        memoryId: id,
        memoryType: 'episodic',
        agent: requireAgent(params.agent, this.agent),
        content: params.content,
        projectRoot: checkoutRoot(cwd),
      });
    });

    await this._runPostEncodeStage('validation', async () => {
      await this._validateEncodedMemory(id, params, embedding);
    });
  }

  /**
   * Re-checks stored anchors against the current project and reports what
   * changed. Exposed on the instance so the CLI, the MCP tool and the
   * maintenance sweep all go through one path.
   */
  ground(options: VerifyAnchorsOptions = {}): GroundingReport {
    return verifyAnchors(this.db, { agent: this.agent, ...options });
  }

  _enqueuePostEncode(id: string, params: EncodeParams, embedding: EncodedEmbedding): Promise<void> {
    const enqueuedAt = performance.now();
    this._pendingPostEncodeIds.add(id);

    const run = async (): Promise<void> => {
      const startedAt = performance.now();
      try {
        if (!this._closed) {
          await this._runPostEncode(id, params, embedding);
        }
      } finally {
        const finishedAt = performance.now();
        this._pendingPostEncodeIds.delete(id);
        this.emit('post-encode-complete', {
          episodeId: id,
          queued_ms: roundMs(startedAt - enqueuedAt),
          processing_ms: roundMs(finishedAt - startedAt),
          total_ms: roundMs(finishedAt - enqueuedAt),
          pending_consolidation_count: this._pendingPostEncodeIds.size,
        } satisfies PostEncodeQueueEvent);
      }
    };

    const task = this._postEncodeQueue.then(run, run);
    this._postEncodeQueue = task.catch(err => {
      this._reportError(err);
    });
    return task;
  }

  private _reportError(err: unknown, operation = 'post-encode'): void {
    if (this.listenerCount('error') > 0) {
      // Caller has opted into error handling; let them route logging.
      this.emit('error', err);
      return;
    }
    // Standard EventEmitter idiom: log only when nobody is listening, so we
    // surface failures by default but don't double-log for apps with structured
    // error pipelines. The MCP server registers a logger listener at startup.
    const stage = (err as { stage?: string })?.stage;
    const prefix = stage ? `[audrey:${operation}:${stage}]` : `[audrey:${operation}]`;
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`${prefix} ${message}`);
  }

  pendingConsolidationIds(): string[] {
    return [...this._pendingPostEncodeIds];
  }

  private async _trackWrite<T>(run: () => Promise<T>): Promise<T> {
    if (this._closed || this._closing) throw new Error('Audrey is closing or closed');
    const task = run();
    this._pendingWrites.add(task);
    try {
      return await task;
    } finally {
      this._pendingWrites.delete(task);
    }
  }

  // Work can enqueue more work. Re-read the queue after each await, under a
  // single deadline, including writes that have not yet received an ID.
  private async _drain(
    includeWrites: boolean,
    timeoutMs?: number,
  ): Promise<PostEncodeQueueDrainResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired =
      timeoutMs === undefined
        ? undefined
        : new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), timeoutMs);
          });
    try {
      while (true) {
        const pending: Promise<unknown>[] = includeWrites ? [...this._pendingWrites] : [];
        if (includeWrites && this._autoConsolidation) pending.push(this._autoConsolidation);
        if (this._pendingPostEncodeIds.size) pending.push(this._postEncodeQueue);
        if (!pending.length) return { drained: true, pendingIds: [] };
        const done = Promise.allSettled(pending);
        if ((await (expired ? Promise.race([done, expired]) : done)) === false) {
          return {
            drained: false,
            pendingIds: this.pendingConsolidationIds(),
            ...(includeWrites && this._pendingWrites.size
              ? { pendingWrites: this._pendingWrites.size }
              : {}),
            ...(includeWrites && this._autoConsolidation ? { autoConsolidationPending: true } : {}),
          };
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  drainPostEncodeQueue(timeoutMs = 5000): Promise<PostEncodeQueueDrainResult> {
    return this._drain(false, timeoutMs);
  }

  async encode(params: EncodeParams): Promise<string> {
    return (await this.encodeDetailed(params)).id;
  }

  async encodeWithDiagnostics(
    params: EncodeParams,
  ): Promise<{ id: string; diagnostics: ProfileDiagnostics; redaction: RedactionSummary }> {
    const profile = new ProfileRecorder('memory_encode');
    const result = await this._trackWrite(() => this._encodeInternal(params, profile));
    return { ...result, diagnostics: profile.finish() };
  }

  async encodeDetailed(params: EncodeParams): Promise<{ id: string; redaction: RedactionSummary }> {
    return this._trackWrite(() => this._encodeInternal(params));
  }

  private _encodeParams(params: EncodeParams): EncodeParams {
    return {
      ...params,
      agent: requireAgent(params.agent, this.agent),
      arousalWeight: this.affectConfig.arousalWeight,
    };
  }

  // Publish only committed rows. The background stages and listeners see
  // the same sanitized fields the embedding provider and SQLite received.
  private _publishEncoded(row: EncodedEpisode, profile?: ProfileRecorder): Promise<void> {
    const { id, redaction, params, vector, buffer } = row;
    if (redaction.redacted) this.emit('redaction', { id, ...redaction });
    this.emit('encode', { ...params, id });
    const enqueue = () => this._enqueuePostEncode(id, params, { vector, buffer });
    return profile ? profile.measureSync('encode.enqueue_background', enqueue) : enqueue();
  }

  private async _encodeInternal(
    params: EncodeParams,
    profile?: ProfileRecorder,
  ): Promise<{ id: string; redaction: RedactionSummary }> {
    await this._waitForEmbeddingWarmup(profile, 'encode.wait_for_warmup');
    if (profile) await profile.measure('encode.ensure_migrated', () => this._ensureMigrated());
    else await this._ensureMigrated();

    const write = () =>
      encodeOne(this.db, this.embeddingProvider, this._encodeParams(params), { profile });
    const row = profile ? await profile.measure('encode.episode', write) : await write();
    const task = this._publishEncoded(row, profile);
    if (row.params.waitForConsolidation) {
      if (profile) await profile.measure('encode.wait_for_consolidation', () => task);
      else await task;
    }
    return { id: row.id, redaction: row.redaction };
  }

  async reflect(
    turns: { role: string; content: string }[],
    options: { agent?: string; projectDir?: string } = {},
  ): Promise<ReflectResult> {
    const agent = requireAgent(options.agent, this.agent);
    if (!this.llmProvider) return { encoded: 0, memories: [], skipped: 'no llm provider' };

    const prompt = buildReflectionPrompt(
      turns.map(turn => ({
        role: turn.role,
        content: redact(turn.content).text,
      })),
    );
    let raw: string;
    try {
      if (typeof this.llmProvider.complete === 'function') {
        raw = (await this.llmProvider.complete(prompt)).content;
      } else if (typeof this.llmProvider.chat === 'function') {
        raw = await this.llmProvider.chat(messagesToLegacyPrompt(prompt));
      } else {
        return { encoded: 0, memories: [], skipped: 'llm provider missing completion method' };
      }
    } catch (err) {
      this._reportError(err, 'reflect');
      return { encoded: 0, memories: [], skipped: 'llm error' };
    }

    let parsed: { memories?: unknown[] };
    try {
      parsed = JSON.parse(raw) as { memories?: unknown[] };
    } catch {
      return { encoded: 0, memories: [], skipped: 'invalid llm response' };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { encoded: 0, memories: [], skipped: 'invalid llm response' };
    }
    const memories = Array.isArray(parsed.memories)
      ? parsed.memories
          .map(normalizeReflectionMemory)
          .filter((mem): mem is ReflectMemory => mem !== null)
          .slice(0, 50)
      : [];
    let encoded = 0;
    for (const mem of memories) {
      const { tags, context } = placeCallerMemory(mem, { projectDir: options.projectDir });
      mem.tags = tags;
      try {
        await this.encode({
          content: mem.content,
          agent,
          source: mem.source,
          salience: mem.salience,
          tags,
          context,
          private: mem.private ?? false,
          affect: mem.affect ?? undefined,
        });
        encoded++;
      } catch (err) {
        this._reportError(err, 'reflect');
      }
    }

    return { encoded, memories };
  }

  encodeBatch(paramsList: EncodeParams[]): Promise<string[]> {
    return this._trackWrite(async () => {
      await this._waitForEmbeddingWarmup();
      await this._ensureMigrated();
      const rows = await encodeEpisodeBatch(
        this.db,
        this.embeddingProvider,
        paramsList.map(params => this._encodeParams(params)),
      );
      const tasks = rows.map(row => this._publishEncoded(row));
      if (rows.some(row => row.params.waitForConsolidation)) await Promise.all(tasks);
      return rows.map(row => row.id);
    });
  }

  async recall(query: string, options: RecallOptions = {}): Promise<RecallResults> {
    return this._recallInternal(query, options);
  }

  async recallWithDiagnostics(
    query: string,
    options: RecallOptions = {},
  ): Promise<{ results: RecallResults; diagnostics: ProfileDiagnostics }> {
    const profile = new ProfileRecorder('memory_recall');
    const results = await this._recallInternal(query, options, profile);
    return { results, diagnostics: profile.finish() };
  }

  async _recallInternal(
    query: string,
    options: RecallOptions = {},
    profile?: ProfileRecorder,
  ): Promise<RecallResults> {
    await this._waitForEmbeddingWarmup(profile, 'recall.wait_for_warmup');
    if (profile) await profile.measure('recall.ensure_migrated', () => this._ensureMigrated());
    else await this._ensureMigrated();

    const results = await recallFn(this.db, this.embeddingProvider, query, {
      ...options,
      agent: options.agent ?? this.agent,
      retrieval: options.retrieval ?? this.defaultRetrievalMode,
      confidenceConfig: this._recallConfig(options),
      profile,
    });
    this._lastRecallCheckAt = new Date().toISOString();
    this._lastRecallErrors = results.errors ?? [];
    return results;
  }

  async *recallStream(query: string, options: RecallOptions = {}): AsyncGenerator<RecallResult> {
    await this._waitForEmbeddingWarmup();
    await this._ensureMigrated();
    yield* recallStreamFn(this.db, this.embeddingProvider, query, {
      ...options,
      agent: options.agent ?? this.agent,
      retrieval: options.retrieval ?? this.defaultRetrievalMode,
      confidenceConfig: this._recallConfig(options),
    });
  }

  _recallConfig(options: RecallOptions): ConfidenceConfig {
    let config: ConfidenceConfig = options.confidenceConfig ?? this.confidenceConfig;
    if (this.contextConfig.enabled && options.context) {
      config = { ...config, retrievalContext: options.context };
    }
    if (this.affectConfig.enabled && options.mood) {
      config = { ...config, retrievalMood: options.mood };
    }
    return config;
  }

  async consolidate(
    options: Partial<ConsolidationOptions> = {},
  ): Promise<ConsolidationResult & { status: string }> {
    await this._ensureMigrated();
    const result = await runConsolidation(this.db, this.embeddingProvider, {
      minClusterSize: options.minClusterSize ?? this.consolidationConfig.minEpisodes,
      similarityThreshold:
        options.similarityThreshold ?? this.consolidationConfig.similarityThreshold,
      agent: requireAgent(options.agent, this.agent),
      extractPrinciple: options.extractPrinciple,
      llmProvider: options.llmProvider ?? this.llmProvider ?? undefined,
    });
    const run = readConsolidationStatus(this.db, result.runId);
    const output = { ...result, status: run?.status ?? 'completed' };
    this.emit('consolidation', output);
    return output;
  }

  decay(
    options: { dormantThreshold?: number; halfLives?: Partial<HalfLives>; agent?: string } = {},
  ): DecayResult {
    const result = applyDecay(this.db, {
      dormantThreshold: options.dormantThreshold ?? this.decayConfig.dormantThreshold,
      halfLives: options.halfLives ?? this.confidenceConfig.halfLives,
      agent: requireAgent(options.agent, this.agent),
    });
    this.emit('decay', result);
    return result;
  }

  rollback(runId: string): { rolledBackMemories: number; restoredEpisodes: number } {
    const result = rollbackConsolidation(this.db, runId);
    this.emit('rollback', { runId, ...result });
    return result;
  }

  async resolveTruth(
    contradictionId: string,
    options: { agent?: string } = {},
  ): Promise<TruthResolution> {
    if (!this.llmProvider) {
      throw new Error('resolveTruth requires an LLM provider');
    }

    return resolveContradiction(
      this.db,
      this.llmProvider,
      contradictionId,
      requireAgent(options.agent, this.agent),
    );
  }

  consolidationHistory(): ConsolidationRunRow[] {
    return getConsolidationHistory(this.db);
  }

  introspect(): IntrospectResult {
    return introspectFn(this.db);
  }

  memoryStatus(): MemoryStatusResult {
    return {
      ...vectorIndexStatus(this.db, this.embeddingProvider.dimensions),
      device: this.embeddingProvider._actualDevice ?? this.embeddingProvider.device ?? null,
      pending_consolidation_count: this._pendingPostEncodeIds.size,
      embedding_warm: this._embeddingWarm,
      warmup_duration_ms: this._warmupDurationMs,
      default_retrieval_mode: this.defaultRetrievalMode,
      recall_degraded: this._lastRecallErrors.length > 0,
      last_recall_check_at: this._lastRecallCheckAt,
      last_recall_errors: this._lastRecallErrors,
    };
  }

  async greeting({
    context,
    recentLimit = 10,
    principleLimit = 5,
    identityLimit = 5,
    scope = 'agent',
    agent = this.agent,
    projectNamespace: project,
    includePrivate = true,
  }: GreetingOptions = {}): Promise<GreetingResult> {
    const memoryScope = resolveMemoryScope(scope, 'agent');
    const memoryAgent = requireAgent(agent, this.agent);
    const publicClause = includePrivate ? '' : 'AND "private" = 0';
    // A project's rows are picked out here rather than in SQL, so the limit
    // has to wait until the others are gone.
    const sqlLimit = (limit: number): number => (project ? -1 : limit);
    const inProject = <Row extends { id: string }>(rows: Row[], limit: number): Row[] => {
      if (!project) return rows;
      const kept: Row[] = [];
      for (const row of rows) {
        if (kept.length >= limit) break;
        if (memoryIdBelongsToProject(this, row.id, project, new Set(), memoryAgent)) kept.push(row);
      }
      return kept;
    };
    const agentClause = memoryScope === 'agent' ? 'AND agent = ?' : '';
    const agentParam = memoryScope === 'agent' ? [memoryAgent] : [];
    const recentRows = this.db
      .prepare(
        `SELECT id, content, source, tags, salience, created_at FROM episodes WHERE "private" = 0 AND superseded_by IS NULL ${agentClause} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...agentParam, sqlLimit(recentLimit)) as GreetingEpisodeRow[];

    const principleRows = this.db
      .prepare(
        `SELECT id, content, salience, created_at FROM semantics WHERE state = ? AND derived_from IS NULL ${publicClause} ${agentClause} ORDER BY salience DESC LIMIT ?`,
      )
      .all('active', ...agentParam, sqlLimit(principleLimit)) as GreetingPrincipleRow[];

    const identityRows = this.db
      .prepare(
        `SELECT id, content, tags, salience, created_at FROM episodes WHERE "private" = 1 AND superseded_by IS NULL ${agentClause} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...agentParam, sqlLimit(identityLimit)) as GreetingIdentityRow[];

    const unresolvedRows = this.db
      .prepare(
        `SELECT id, content, tags, salience, created_at
         FROM episodes
         WHERE EXISTS (
           SELECT 1
           FROM json_each(CASE WHEN json_valid(episodes.tags) THEN episodes.tags ELSE '[]' END)
           WHERE json_each.type = 'text' AND json_each.value = 'unresolved'
         )
           AND salience > 0.3
           AND superseded_by IS NULL
           ${publicClause}
           ${agentClause}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...agentParam, sqlLimit(10)) as GreetingUnresolvedRow[];

    const rawAffectRows = this.db
      .prepare(
        `SELECT id, affect FROM episodes WHERE affect IS NOT NULL AND affect != '{}' AND superseded_by IS NULL ${agentClause} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...agentParam, sqlLimit(20)) as AffectRow[];

    const affectParsed = inProject(rawAffectRows, 20)
      .map(r => {
        try {
          return JSON.parse(r.affect) as Affect;
        } catch {
          return null;
        }
      })
      .filter((a): a is Affect => a !== null && a.valence !== undefined);

    let mood: { valence: number; arousal: number; samples: number };
    if (affectParsed.length === 0) {
      mood = { valence: 0, arousal: 0, samples: 0 };
    } else {
      const sumV = affectParsed.reduce((s, a) => s + (a.valence ?? 0), 0);
      const sumA = affectParsed.reduce((s, a) => s + (a.arousal ?? 0), 0);
      mood = {
        valence: sumV / affectParsed.length,
        arousal: sumA / affectParsed.length,
        samples: affectParsed.length,
      };
    }

    const result: GreetingResult = {
      recent: inProject(recentRows, recentLimit),
      principles: inProject(principleRows, principleLimit),
      mood,
      unresolved: inProject(unresolvedRows, 10),
      identity: includePrivate ? inProject(identityRows, identityLimit) : [],
    };

    if (context) {
      const contextual = await this.recall(context, {
        // Matches from other projects are dropped below, so look further.
        limit: project ? 20 : 5,
        includePrivate,
        scope: memoryScope,
        agent: memoryAgent,
      });
      result.contextual = inProject(contextual, 5);
    }

    return result;
  }

  async dream(
    options: {
      minClusterSize?: number;
      similarityThreshold?: number;
      dormantThreshold?: number;
      agent?: string;
    } = {},
  ): Promise<DreamResult> {
    await this._ensureMigrated();
    const agent = requireAgent(options.agent, this.agent);

    const consolidation = await this.consolidate({
      minClusterSize: options.minClusterSize,
      similarityThreshold: options.similarityThreshold,
      agent,
    });

    const decay = this.decay({
      dormantThreshold: options.dormantThreshold,
      agent,
    });

    const stats = this.introspect();

    const result: DreamResult = {
      consolidation,
      decay,
      stats,
    };

    this.emit('dream', result);
    return result;
  }

  export(): object {
    return exportMemories(this.db);
  }

  import(snapshot: unknown): Promise<void> {
    return this._trackWrite(async () => {
      // Resize an empty store only. An occupied store rejects the import
      // without sending its existing memories to the new provider.
      if (this._migrationPending && isDatabaseEmpty(this.db)) await this._ensureMigrated();
      await importMemories(this.db, this.embeddingProvider, snapshot);
    });
  }

  startAutoConsolidate(intervalMs: number, options: Partial<ConsolidationOptions> = {}): void {
    if (this._closed || this._closing) throw new Error('Audrey is closing or closed');
    if (!Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 2_147_483_647) {
      throw new Error(
        'Auto-consolidation interval must be an integer between 1000 and 2147483647 ms',
      );
    }
    if (this._autoConsolidateTimer) {
      throw new Error('Auto-consolidation is already running');
    }
    this._autoConsolidateTimer = setInterval(() => {
      if (this._autoConsolidation) return;
      this._autoConsolidation = this.consolidate(options)
        .catch(err => this._reportError(err, 'auto-consolidate'))
        .finally(() => {
          this._autoConsolidation = null;
        });
    }, intervalMs);
    if (typeof this._autoConsolidateTimer.unref === 'function') {
      this._autoConsolidateTimer.unref();
    }
  }

  stopAutoConsolidate(): void {
    if (this._autoConsolidateTimer) {
      clearInterval(this._autoConsolidateTimer);
      this._autoConsolidateTimer = null;
    }
  }

  suggestConsolidationParams(): {
    minClusterSize: number;
    similarityThreshold: number;
    confidence: string;
  } {
    return suggestParamsFn(this.db);
  }

  validate(
    input: MemoryValidateInput,
    deferredNotifications?: Array<() => void>,
  ): MemoryValidateResult | null {
    input = { ...input, agent: requireAgent(input.agent, this.agent) };
    let preflightMetadata: Record<string, unknown> | null = null;
    if (input.preflightEventId) {
      const preflightEvent = this.db
        .prepare('SELECT event_type, metadata FROM memory_events WHERE id = ? AND actor_agent = ?')
        .get(input.preflightEventId, input.agent) as
        { event_type: string; metadata: string | null } | undefined;
      if (!preflightEvent) {
        throw new ValidateLineageError(
          'PREFLIGHT_NOT_FOUND',
          `preflight_event_id ${input.preflightEventId} was not found`,
        );
      }
      if (preflightEvent.event_type !== 'PreToolUse') {
        throw new ValidateLineageError(
          'PREFLIGHT_WRONG_TYPE',
          `preflight_event_id ${input.preflightEventId} is not a PreToolUse event`,
        );
      }
      if (preflightEvent.metadata) {
        try {
          preflightMetadata = JSON.parse(preflightEvent.metadata) as Record<string, unknown>;
        } catch {
          preflightMetadata = null;
        }
      }
      const preflightEvidenceIds = Array.isArray(preflightMetadata?.preflight_evidence_ids)
        ? preflightMetadata.preflight_evidence_ids.filter(
            (id): id is string => typeof id === 'string',
          )
        : [];
      if (preflightEvidenceIds.length > 0 && !preflightEvidenceIds.includes(input.id)) {
        throw new ValidateLineageError(
          'LINEAGE_REJECTED',
          `memory id ${input.id} was not evidence for preflight_event_id ${input.preflightEventId}`,
        );
      }
      const preflightActionKey =
        typeof preflightMetadata?.audrey_guard_action_key === 'string'
          ? preflightMetadata.audrey_guard_action_key
          : undefined;
      if (input.actionKey && preflightActionKey && input.actionKey !== preflightActionKey) {
        throw new ValidateLineageError(
          'ACTION_KEY_MISMATCH',
          'action_key does not match the preflight event action key',
        );
      }
      if (!input.actionKey && preflightActionKey) {
        input = { ...input, actionKey: preflightActionKey };
      }
      if (!input.evidenceIds && preflightEvidenceIds.length > 0) {
        input = { ...input, evidenceIds: preflightEvidenceIds };
      }
    }

    const result = applyFeedback(this.db, input);
    if (result) {
      // Audit row in memory_events so audrey impact can show
      // helpful-vs-wrong breakdown over a window. Outcome is mapped onto the
      // events-table enum: helpful → succeeded, wrong → failed, used → unknown.
      // The original outcome string is preserved in metadata.
      const eventOutcome =
        input.outcome === 'helpful'
          ? 'succeeded'
          : input.outcome === 'wrong'
            ? 'failed'
            : 'unknown';
      insertEvent(this.db, {
        eventType: 'Validate',
        source: 'memory_validate',
        actorAgent: input.agent,
        outcome: eventOutcome,
        redactionState: 'clean',
        metadata: {
          memory_id: result.id,
          memory_type: result.type,
          outcome: input.outcome,
          salience_after: result.salience,
          usage_count_after: result.usageCount,
          ...(input.preflightEventId ? { preflight_event_id: input.preflightEventId } : {}),
          ...(input.actionKey ? { audrey_guard_action_key: input.actionKey } : {}),
          ...(input.evidenceIds ? { preflight_evidence_ids: input.evidenceIds } : {}),
        },
      });
      const notify = () => {
        this.emit('validate', result);
      };
      if (deferredNotifications) deferredNotifications.push(notify);
      else notify();
    }
    return result;
  }

  impact(
    options: {
      windowDays?: number;
      limit?: number;
      scope?: RecallOptions['scope'];
      agent?: string;
    } = {},
  ): ImpactReport {
    const scope = resolveMemoryScope(options.scope, 'agent');
    const agent = scope === 'agent' ? requireAgent(options.agent, this.agent) : undefined;
    return buildImpactReport(this.db, options.windowDays ?? 7, options.limit ?? 5, agent);
  }

  forget(id: string, options: { purge?: boolean } = {}): ForgetResult {
    const result = forgetMemory(this.db, id, options);
    this.emit('forget', result);
    return result;
  }

  async forgetByQuery(
    query: string,
    options: { minSimilarity?: number; purge?: boolean; agent?: string | null } = {},
  ): Promise<ForgetResult | null> {
    await this._ensureMigrated();
    // A fuzzy match that deletes must not reach across agent namespaces by
    // default. agent: null explicitly widens to all agents (admin cleanup).
    const agent = options.agent === null ? undefined : requireAgent(options.agent, this.agent);
    const result = await forgetByQueryFn(this.db, this.embeddingProvider, query, {
      minSimilarity: options.minSimilarity,
      purge: options.purge,
      agent,
    });
    if (result) this.emit('forget', result);
    return result;
  }

  deletionLog(
    options: { memoryId?: string; agent?: string; limit?: number } = {},
  ): MemoryDeletion[] {
    return deletionLog(this.db, options);
  }

  purge(): PurgeResult {
    const result = purgeMemories(this.db);
    this.emit('purge', result);
    return result;
  }

  close(): void {
    if (this._closed) return;
    this._closed = true;
    this.stopAutoConsolidate();
    if (this._pendingPostEncodeIds.size > 0) {
      // Sync close() can't await; emit a clear signal so callers can spot data loss.
      // Use closeAsync() (preferred) or call drainPostEncodeQueue() before close() to avoid this.
      console.error(
        `[audrey] close() called with ${this._pendingPostEncodeIds.size} pending post-encode tasks ` +
          `(use closeAsync() or await drainPostEncodeQueue() first to avoid losing consolidation work)`,
      );
    }
    closeDatabase(this.db);
  }

  closeAsync(timeoutMs = 5000): Promise<PostEncodeQueueDrainResult | undefined> {
    if (this._closed) return Promise.resolve(undefined);
    if (this._closing) return this._closing;
    this.stopAutoConsolidate();
    this._closing = (async () => {
      const busy =
        this._pendingWrites.size || this._autoConsolidation || this._pendingPostEncodeIds.size;
      const result = busy ? await this._drain(true, timeoutMs) : undefined;
      this._closed = true;
      closeDatabase(this.db);
      return result;
    })();
    return this._closing;
  }

  async waitForIdle(): Promise<void> {
    await this._drain(true);
  }

  observeTool(
    input: ObserveToolInput,
    deferredNotifications?: Array<() => void>,
  ): ObserveToolResult {
    const result = observeTool(this.db, {
      ...input,
      cwd: input.cwd && absoluteDirectory(input.cwd),
      actorAgent: requireAgent(input.actorAgent, this.agent),
    });
    const notify = () => {
      this.emit('tool-observed', result.event);
    };
    if (deferredNotifications) deferredNotifications.push(notify);
    else notify();
    return result;
  }

  listEvents(query: EventQuery = {}): MemoryEvent[] {
    return listEvents(this.db, query);
  }

  countEvents(query: EventQuery = {}): number {
    return countEvents(this.db, query);
  }

  recentFailures(
    options: {
      since?: string;
      limit?: number;
      actorAgent?: string;
      scope?: RecallOptions['scope'];
      cwd?: string;
      includeResolved?: boolean;
    } = {},
  ): FailurePattern[] {
    const scope = resolveMemoryScope(options.scope, 'agent');
    return recentFailures(this.db, {
      since: options.since,
      limit: options.limit,
      cwd: options.cwd,
      includeResolved: options.includeResolved,
      ...(scope === 'agent' ? { actorAgent: requireAgent(options.actorAgent, this.agent) } : {}),
    });
  }

  async capsule(query: string, options: CapsuleOptions = {}): Promise<MemoryCapsule> {
    const capsule = await buildCapsule(this, query, options);
    this.emit('capsule', capsule);
    return capsule;
  }

  async preflight(action: string, options: PreflightOptions = {}): Promise<MemoryPreflight> {
    const preflight = await buildPreflight(this, action, options);
    this.emit('preflight', preflight);
    return preflight;
  }

  async beforeAction(action: string, options: GuardBeforeOptions = {}): Promise<GuardDecision> {
    const decision = await guardBeforeAction(this, action, options);
    this.emit('guard-before', decision);
    return decision;
  }

  afterAction(input: GuardAfterInput): GuardOutcome {
    const outcome = guardAfterAction(this, input);
    this.emit('guard-after', outcome);
    return outcome;
  }

  async reflexes(action: string, options: ReflexOptions = {}): Promise<MemoryReflexReport> {
    const report = await buildReflexReport(this, action, options);
    this.emit('reflexes', report);
    return report;
  }

  findPromotionCandidates(options: FindCandidatesOptions = {}): PromotionCandidate[] {
    return findPromotionCandidates(this.db, { ...options, agent: options.agent ?? this.agent });
  }

  async promote(options: PromoteOptions = {}): Promise<PromoteResult> {
    const target: PromotionTarget = options.target ?? 'claude-rules';
    if (target !== 'claude-rules') {
      throw new Error(
        `promote target "${target}" is not implemented yet. PR 4 v1 ships claude-rules only.`,
      );
    }

    const dryRun = options.dryRun ?? !options.yes;
    const projectDir = pathResolve(options.projectDir ?? process.cwd());

    // A rule file instructs every later session in the project it is written
    // to, so by default only that project's own memories may become one.
    const ranked = findPromotionCandidates(this.db, {
      minConfidence: options.minConfidence,
      minEvidence: options.minEvidence,
      limit: Infinity,
      target,
      agent: this.agent,
    });
    const namespace = projectNamespace(projectDir);
    const eligible = options.allProjects
      ? ranked
      : ranked.filter(({ memory_id }) => memoryIdBelongsToProject(this, memory_id, namespace));
    const candidates = eligible.slice(0, options.limit ?? 20);

    // Guard against malicious project_dir from MCP/HTTP callers writing
    // .claude/rules/*.md to arbitrary locations — those files are read by
    // Claude Code on the next session, making this a persistent
    // prompt-injection vector. By default the path must be under cwd or one
    // of the explicit AUDREY_PROMOTE_ROOTS entries.
    if (!dryRun) {
      const allowedRoots = [pathResolve(process.cwd())];
      const extra = process.env.AUDREY_PROMOTE_ROOTS;
      if (extra) {
        // path.delimiter, not a raw [:;] split: "B:\projects" would
        // otherwise shatter on its own drive-letter colon on Windows.
        for (const root of extra
          .split(pathDelimiter)
          .map(s => s.trim())
          .filter(Boolean)) {
          allowedRoots.push(pathResolve(root));
        }
      }
      // isContainedIn canonicalizes both sides, so a junction or symlink
      // inside an allowed root cannot smuggle the write elsewhere.
      const isUnderAllowedRoot = allowedRoots.some(root => isContainedIn(root, projectDir));
      if (!isUnderAllowedRoot) {
        throw new Error(
          `promote: refusing to write to ${projectDir} — path is outside cwd and AUDREY_PROMOTE_ROOTS. ` +
            `Set AUDREY_PROMOTE_ROOTS=<path1>${pathDelimiter}<path2> to allow additional locations.`,
        );
      }
    }
    const promotedAt = new Date().toISOString();
    const docs = renderAllRules(candidates, promotedAt);
    const resolvedPaths = docs.map(doc => doc.relativePath);

    const applied: PromotionWriteResult[] = [];

    if (!dryRun) {
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]!;
        const doc = docs[i]!;
        const absolutePath = join(projectDir, doc.relativePath);
        if (!isContainedIn(projectDir, absolutePath)) {
          throw new Error(
            'promote: refusing to write a rule outside the project through a symlink',
          );
        }
        mkdirSync(dirname(absolutePath), { recursive: true });
        if (!isContainedIn(projectDir, absolutePath)) {
          throw new Error('promote: rule destination changed outside the project');
        }
        const promotion = {
          target,
          actorAgent: this.agent,
          memoryIds: [candidate.memory_id],
          promotedAt,
        };
        const preserveExistingRule = (relativePath: string, mustMatch: boolean): boolean => {
          const existingPath = join(projectDir, relativePath);
          if (!isContainedIn(projectDir, existingPath)) {
            throw new Error('promote: refusing to inspect a rule outside the project');
          }
          try {
            const existing = lstatSync(existingPath);
            if (existing.isSymbolicLink() || !existing.isFile()) {
              throw new Error('promote: refusing to replace a non-file rule destination');
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
          }
          if (!claudeRuleHasProvenance(readFileSync(existingPath, 'utf8'), candidate)) {
            if (mustMatch) {
              throw new Error(
                'promote: refusing to overwrite an existing rule with different provenance',
              );
            }
            return false;
          }
          recordPromotion(this.db, {
            ...promotion,
            relativePath,
            absolutePath: existingPath,
          });
          resolvedPaths[i] = relativePath;
          return true;
        };
        if (preserveExistingRule(doc.relativePath, true)) continue;
        const legacyPath = legacyClaudeRuleRelativePath(candidate);
        const legacyDirectory = legacyPath.slice(0, legacyPath.lastIndexOf('/') + 1);
        const legacyName = legacyPath.slice(legacyDirectory.length);
        const legacyStem = legacyName.slice(0, -3);
        // Older renderAllRules disambiguated colliding truncated IDs with
        // numbered suffixes. Inspect actual files, rather than guessing how
        // many suffixes were once written, and require the complete provenance.
        const legacyNames = readdirSync(dirname(absolutePath), { withFileTypes: true })
          .filter(entry => entry.isFile())
          .map(entry => entry.name)
          .filter(
            name =>
              name === legacyName ||
              (name.startsWith(`${legacyStem}-`) &&
                /^[1-9][0-9]*\.md$/.test(name.slice(legacyStem.length + 1))),
          );
        if (legacyNames.some(name => preserveExistingRule(legacyDirectory + name, false))) continue;

        // Publish a complete file only if its destination is still absent.
        // A racing promotion must never overwrite an existing, edited rule.
        const temporary = `${absolutePath}.${randomUUID()}.tmp`;
        try {
          const fd = openSync(temporary, 'wx', 0o600);
          try {
            writeFileSync(fd, doc.body, 'utf8');
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          if (!isContainedIn(projectDir, dirname(absolutePath))) {
            throw new Error('promote: rule directory changed outside the project');
          }
          try {
            linkSync(temporary, absolutePath);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EEXIST') {
              if (preserveExistingRule(doc.relativePath, true)) continue;
              throw error;
            }
            // Filesystems without hard links (exFAT, some network and container
            // mounts) keep the no-overwrite guarantee through an exclusive create.
            if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS') {
              throw error;
            }
            if (!writeExclusively(absolutePath, doc.body)) {
              if (preserveExistingRule(doc.relativePath, true)) continue;
              throw new Error(`promote: rule destination already exists: ${doc.relativePath}`, {
                cause: error,
              });
            }
          }
        } finally {
          rmSync(temporary, { force: true });
        }

        this.db
          .transaction(() => {
            recordPromotion(this.db, {
              ...promotion,
              relativePath: doc.relativePath,
              absolutePath,
            });
            insertEvent(this.db, {
              eventType: 'Promotion',
              source: 'promote-command',
              actorAgent: this.agent,
              toolName: target,
              outcome: 'succeeded',
              cwd: projectDir,
              fileFingerprints: [doc.relativePath],
              redactionState: 'clean',
              metadata: {
                memory_ids: [candidate.memory_id],
                memory_type: candidate.memory_type,
                candidate_id: candidate.candidate_id,
                confidence: Number(candidate.confidence.toFixed(3)),
                evidence_count: candidate.evidence_count,
                failure_prevented: candidate.failure_prevented,
                score: Number(candidate.score.toFixed(2)),
                target,
                absolute_path: absolutePath,
                relative_path: doc.relativePath,
                overwritten: false,
              },
            });
          })
          .immediate();

        applied.push({
          candidate_id: candidate.candidate_id,
          memory_id: candidate.memory_id,
          target,
          relative_path: doc.relativePath,
          absolute_path: absolutePath,
          overwritten: false,
        });
      }
    }

    const result: PromoteResult = {
      target,
      dry_run: dryRun,
      project_dir: projectDir,
      promoted_at: promotedAt,
      candidates: candidates.map((c, i) => ({
        ...c,
        rendered_path: resolvedPaths[i]!,
      })),
      other_projects: ranked.length - eligible.length,
      applied,
    };
    this.emit('promote', result);
    return result;
  }
}

export interface PromoteOptions {
  target?: PromotionTarget;
  minConfidence?: number;
  minEvidence?: number;
  limit?: number;
  dryRun?: boolean;
  yes?: boolean;
  projectDir?: string;
  /** Also take memories from other projects, or with no recorded project. */
  allProjects?: boolean;
}

export interface PromotionCandidateWithPath extends PromotionCandidate {
  rendered_path: string;
}

export interface PromotionWriteResult {
  candidate_id: string;
  memory_id: string;
  target: PromotionTarget;
  relative_path: string;
  absolute_path: string;
  overwritten: boolean;
}

export interface PromoteResult {
  target: PromotionTarget;
  dry_run: boolean;
  project_dir: string;
  promoted_at: string;
  candidates: PromotionCandidateWithPath[];
  /** Candidates left out because not all of their evidence is from this project. */
  other_projects: number;
  applied: PromotionWriteResult[];
}

// Re-exports so the rules-compiler output is easy to consume by callers.
export type { RuleDoc };

function readConsolidationStatus(db: Database, runId: string): StatusRow | undefined {
  return db.prepare('SELECT status FROM consolidation_runs WHERE id = ?').get(runId) as
    StatusRow | undefined;
}
