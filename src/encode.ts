import Database from './sqlite.js';
import type {
  Affect,
  CausalParams,
  EmbeddingProvider,
  RedactionSummary,
  EncodeParams,
} from './types.js';
import { assertEmbedding, embedBatchChecked } from './embedding.js';
import { generateId } from './ulid.js';
import { sourceReliability } from './confidence.js';
import { arousalSalienceBoost } from './affect.js';
import { insertFTSEpisode } from './fts.js';
import { refreshVectorRow } from './db.js';
import type { ProfileRecorder } from './profile.js';
import { requireAgent } from './utils.js';
import { redact, redactJson, type RedactionHit } from './redact.js';

export interface SanitizedEncodeFields {
  content: string;
  context: Record<string, string>;
  affect: Partial<Affect>;
  tags?: string[];
  causal?: CausalParams;
}

export interface EncodeEpisodeOptions {
  profile?: ProfileRecorder;
  vector?: number[];
  onVector?: (vector: number[], buffer: Buffer) => void;
  onRedaction?: (summary: RedactionSummary) => void;
  /**
   * Hands back the post-redaction field values — what actually landed in the
   * row. Anything that continues past encode (grounding, background
   * validation, the contradiction prompt sent to a cloud LLM) must be built
   * from these, never from the caller's raw params.
   */
  onSanitized?: (sanitized: SanitizedEncodeFields) => void;
}

function mergeRedactionHits(...sets: RedactionHit[][]): RedactionHit[] {
  const counts = new Map<RedactionHit['class'], number>();
  for (const set of sets) {
    for (const hit of set) {
      counts.set(hit.class, (counts.get(hit.class) ?? 0) + hit.count);
    }
  }
  return [...counts.entries()].map(([cls, count]) => ({ class: cls, count }));
}

/**
 * Shape checks shared by the single and batch encode paths, so a batch is
 * rejected whole before any of its items is written.
 */
export function assertEncodeInput(input: {
  content: unknown;
  salience?: unknown;
  tags?: unknown;
  context?: unknown;
  supersedes?: unknown;
  causal?: unknown;
  affect?: Affect;
  private?: boolean;
}): void {
  const { content, salience, tags, context, supersedes, causal } = input;
  if (typeof content !== 'string' || !content.trim())
    throw new Error('content must be a non-empty string');
  if (
    salience !== undefined &&
    (typeof salience !== 'number' || !Number.isFinite(salience) || salience < 0 || salience > 1)
  )
    throw new Error('salience must be between 0 and 1');
  if (
    tags !== undefined &&
    tags !== null &&
    (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string'))
  )
    throw new Error('tags must be an array of strings');
  const { affect } = input;
  if (
    affect !== undefined &&
    (!affect ||
      typeof affect !== 'object' ||
      Array.isArray(affect) ||
      [affect.valence, affect.arousal].some(
        value => value !== undefined && !Number.isFinite(value),
      ) ||
      (affect.label !== undefined && typeof affect.label !== 'string'))
  ) {
    throw new Error('affect must contain finite numbers and an optional string label');
  }
  if (input.private !== undefined && typeof input.private !== 'boolean') {
    throw new Error('private must be a boolean');
  }
  if (
    context !== undefined &&
    (!context ||
      typeof context !== 'object' ||
      Array.isArray(context) ||
      Object.values(context).some(value => typeof value !== 'string'))
  ) {
    throw new Error('context must be an object containing only string values');
  }
  if (supersedes !== undefined && (typeof supersedes !== 'string' || !supersedes.trim())) {
    throw new Error('supersedes must be a non-empty episode id');
  }
  if (
    causal !== undefined &&
    (!causal ||
      typeof causal !== 'object' ||
      Array.isArray(causal) ||
      [(causal as CausalParams).trigger, (causal as CausalParams).consequence].some(
        value => value !== undefined && typeof value !== 'string',
      ))
  ) {
    throw new Error('causal must contain string trigger and consequence values');
  }
}

interface PreparedEpisode {
  params: EncodeParams & SanitizedEncodeFields & { agent: string };
  redaction: RedactionSummary;
  reliability: number;
  effectiveSalience: number;
}

export interface EncodedEpisode {
  id: string;
  params: PreparedEpisode['params'];
  redaction: RedactionSummary;
  vector: number[];
  buffer: Buffer;
}

function prepareEpisode(input: EncodeParams): PreparedEpisode {
  assertEncodeInput(input);
  const {
    content,
    source,
    agent = 'default',
    salience = 0.5,
    causal,
    tags,
    context = {},
    affect = {},
    arousalWeight = 0.3,
  } = input;
  const ownerAgent = requireAgent(agent);
  const reliability = sourceReliability(source);

  // Storage boundary: this is the primary ingestion path (memory_encode,
  // POST /v1/encode, Audrey.encode), so content/context/affect are always
  // filtered through redact() before they reach the episodes row, the FTS
  // index, or the embedding model. redact() is a no-op on ordinary prose.
  const contentResult = redact(content);
  const redactedContent = contentResult.text;

  const contextResult = redactJson(context);
  const redactedContext = contextResult.value as Record<string, string>;
  const contextHits = contextResult.redactions;

  const affectResult = redactJson(affect);

  const tagResults = tags?.map(tag => redact(tag));
  const redactedTags = tagResults?.map(result => result.text);
  const triggerResult = causal?.trigger ? redact(causal.trigger) : undefined;
  const consequenceResult = causal?.consequence ? redact(causal.consequence) : undefined;
  const redactedCausal = causal
    ? {
        trigger: triggerResult?.text,
        consequence: consequenceResult?.text,
      }
    : undefined;
  const mergedHits = mergeRedactionHits(
    contentResult.redactions,
    contextHits,
    affectResult.redactions,
    ...(tagResults?.map(result => result.redactions) ?? []),
    triggerResult?.redactions ?? [],
    consequenceResult?.redactions ?? [],
  );
  const redactionSummary: RedactionSummary = {
    redacted: mergedHits.length > 0,
    classes: mergedHits.map(hit => hit.class),
    count: mergedHits.reduce((sum, hit) => sum + hit.count, 0),
  };
  const boost = arousalSalienceBoost(affect.arousal);
  return {
    params: {
      ...input,
      agent: ownerAgent,
      content: redactedContent,
      context: redactedContext,
      affect: affectResult.value as Affect,
      tags: redactedTags,
      causal: redactedCausal,
    },
    redaction: redactionSummary,
    reliability,
    effectiveSalience: Math.max(0, Math.min(1, salience + boost * arousalWeight)),
  };
}

// All provider work finishes before entering the single or batch transaction.
function insertEpisode(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  prepared: PreparedEpisode,
  vector: number[],
  embeddingBuffer: Buffer,
): EncodedEpisode {
  const { params, reliability, effectiveSalience, redaction } = prepared;
  const {
    agent: ownerAgent,
    source,
    supersedes,
    private: isPrivate,
    content,
    context,
    affect,
    tags,
    causal,
  } = params;
  const id = generateId();
  const now = new Date().toISOString();

  if (
    supersedes &&
    !db.prepare('SELECT id FROM episodes WHERE id = ? AND agent = ?').get(supersedes, ownerAgent)
  ) {
    throw new Error('supersedes must identify an episode owned by the acting agent');
  }
  db.prepare(
    `
      INSERT INTO episodes (
        id, content, embedding, source, agent, source_reliability, salience, context, affect,
        tags, causal_trigger, causal_consequence, created_at,
        embedding_model, embedding_version, supersedes, "private"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  ).run(
    id,
    content,
    embeddingBuffer,
    source,
    ownerAgent,
    reliability,
    effectiveSalience,
    JSON.stringify(context),
    JSON.stringify(affect),
    tags ? JSON.stringify(tags) : null,
    causal?.trigger || null,
    causal?.consequence || null,
    now,
    embeddingProvider.modelName,
    embeddingProvider.modelVersion,
    supersedes || null,
    isPrivate ? 1 : 0,
  );
  db.prepare(
    'INSERT INTO vec_episodes(id, agent, embedding, source, consolidated) VALUES (?, ?, ?, ?, ?)',
  ).run(id, ownerAgent, embeddingBuffer, source, BigInt(0));
  insertFTSEpisode(db, id, content, tags ?? null);
  if (supersedes) {
    db.prepare('UPDATE episodes SET superseded_by = ? WHERE id = ? AND agent = ?').run(
      id,
      supersedes,
      ownerAgent,
    );
    refreshVectorRow(db, 'episodes', supersedes);
  }
  return { id, params, redaction, vector, buffer: embeddingBuffer };
}

export async function encodeOne(
  db: Database,
  provider: EmbeddingProvider,
  input: EncodeParams,
  options: EncodeEpisodeOptions = {},
): Promise<EncodedEpisode> {
  const prepared = prepareEpisode(input);
  const { profile } = options;
  const embed = () => provider.embed(prepared.params.content);
  const vector =
    options.vector ?? (profile ? await profile.measure('encode.embedding', embed) : await embed());
  assertEmbedding(vector, provider.dimensions);
  const convert = () => provider.vectorToBuffer(vector);
  const buffer = profile ? profile.measureSync('encode.vector_to_buffer', convert) : convert();
  const write = db.transaction(() => insertEpisode(db, provider, prepared, vector, buffer));
  return profile ? profile.measureSync('encode.write_episode', write.immediate) : write.immediate();
}

export async function encodeEpisode(
  db: Database,
  provider: EmbeddingProvider,
  input: EncodeParams,
  options: EncodeEpisodeOptions = {},
): Promise<string> {
  const { id, params, redaction, vector, buffer } = await encodeOne(db, provider, input, options);
  const { content, context, affect, tags, causal } = params;
  options.onRedaction?.(redaction);
  options.onSanitized?.({ content, context, affect, tags, causal });
  options.onVector?.(vector, buffer);
  return id;
}

export async function encodeEpisodeBatch(
  db: Database,
  provider: EmbeddingProvider,
  inputs: EncodeParams[],
): Promise<EncodedEpisode[]> {
  if (!inputs.length) return [];
  const prepared = inputs.map(prepareEpisode);
  const vectors = await embedBatchChecked(
    provider,
    prepared.map(row => row.params.content),
  );
  const buffers = vectors.map(vector => provider.vectorToBuffer(vector));
  return db
    .transaction(() =>
      prepared.map((row, i) => insertEpisode(db, provider, row, vectors[i]!, buffers[i]!)),
    )
    .immediate();
}
