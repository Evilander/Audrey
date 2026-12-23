import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EmbeddingConfig, EmbeddingProvider } from './types.js';
import { describeHttpError, requireApiKey } from './utils.js';

/** Check the Float32 representation SQLite will use for cosine distance. */
export function assertEmbedding(vector: number[], dimensions: number): void {
  if ((!Array.isArray(vector) && !ArrayBuffer.isView(vector)) || vector.length !== dimensions) {
    throw new Error(`Invalid embedding vector: expected ${dimensions} dimensions`);
  }
  let nonzero = false;
  for (const value of vector) {
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
      throw new Error('Invalid embedding vector: expected finite Float32 values');
    }
    if (Math.fround(value) !== 0) nonzero = true;
  }
  if (!nonzero)
    throw new Error('Invalid embedding vector: cosine distance requires a nonzero vector');
}

export async function embedBatchChecked(
  provider: EmbeddingProvider,
  texts: string[],
): Promise<number[][]> {
  const vectors = await provider.embedBatch(texts);
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(
      `embedBatch returned ${vectors?.length ?? 0} vectors for ${texts.length} inputs`,
    );
  }
  for (const vector of vectors) assertEmbedding(vector, provider.dimensions);
  return vectors;
}

/** Validate each provider response before appending it, so a short batch cannot shift later rows. */
export async function embedRows(
  provider: EmbeddingProvider,
  rows: readonly { content: string }[],
  label: string,
): Promise<number[][]> {
  const batchSize = 256;
  const vectors: number[][] = [];
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const texts = rows.slice(offset, offset + batchSize).map(row => row.content);
    try {
      vectors.push(...(await embedBatchChecked(provider, texts)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${label}: embedBatch failed (rows ${offset}-${offset + texts.length - 1}): ${message}`,
        { cause: error },
      );
    }
  }
  return vectors;
}

export class MockEmbeddingProvider implements EmbeddingProvider {
  dimensions: number;
  modelName: string;
  modelVersion: string;

  constructor({ dimensions = 64 }: Partial<EmbeddingConfig> = {}) {
    this.dimensions = dimensions ?? 64;
    this.modelName = 'mock-embedding';
    this.modelVersion = '1.0.0';
  }

  async embed(text: string): Promise<number[]> {
    const hash = createHash('sha256').update(text).digest();
    const vector = new Array<number>(this.dimensions);
    for (let i = 0; i < this.dimensions; i++) {
      vector[i] = (hash[i % hash.length]! / 255) * 2 - 1;
    }
    const magnitude = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    return vector.map(v => v / magnitude);
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map(t => this.embed(t)));
  }

  vectorToBuffer(vector: number[]): Buffer {
    return Buffer.from(new Float32Array(vector).buffer);
  }

  bufferToVector(buffer: Buffer): number[] {
    return Array.from(new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4));
  }
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  apiKey: string | undefined;
  model: string;
  dimensions: number;
  timeout: number;
  batchSize: number;
  modelName: string;
  modelVersion: string;

  constructor({
    apiKey,
    model = 'text-embedding-3-small',
    dimensions = 1536,
    timeout = 30000,
    batchSize = 256,
  }: Partial<EmbeddingConfig> = {}) {
    this.apiKey = apiKey || process.env.OPENAI_API_KEY;
    this.model = model ?? 'text-embedding-3-small';
    this.dimensions = dimensions ?? 1536;
    this.timeout = timeout ?? 30000;
    this.batchSize = batchSize ?? 256;
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1)
      throw new RangeError('OpenAI embedding batchSize must be a positive integer.');
    this.modelName = this.model;
    this.modelVersion = 'latest';
  }

  async embed(text: string): Promise<number[]> {
    requireApiKey(this.apiKey, 'OpenAI embedding', 'OPENAI_API_KEY');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ input: text, model: this.model, dimensions: this.dimensions }),
        signal: controller.signal,
      });
      if (!response.ok)
        throw new Error(`OpenAI embedding failed: ${await describeHttpError(response)}`);
      const data = (await response.json()) as { data?: { embedding: number[] }[] };
      const first = data.data?.[0]?.embedding;
      if (!first) throw new Error('OpenAI embedding response contained no embeddings');
      return first;
    } finally {
      clearTimeout(timer);
    }
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    requireApiKey(this.apiKey, 'OpenAI embedding', 'OPENAI_API_KEY');
    const out: number[][] = [];

    for (let offset = 0; offset < texts.length; offset += this.batchSize) {
      const chunk = texts.slice(offset, offset + this.batchSize);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeout);
      try {
        const response = await fetch('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ input: chunk, model: this.model, dimensions: this.dimensions }),
          signal: controller.signal,
        });
        if (!response.ok)
          throw new Error(`OpenAI embedding failed: ${await describeHttpError(response)}`);
        const data = (await response.json()) as {
          data?: { embedding?: number[]; index?: number }[];
        };
        if (!Array.isArray(data.data) || data.data.length === 0) {
          throw new Error('OpenAI embedBatch response contained no embeddings');
        }
        if (data.data.length !== chunk.length) {
          throw new Error(
            `OpenAI embedBatch returned ${data.data.length} embeddings for ${chunk.length} inputs at offset ${offset}`,
          );
        }
        const indexed = data.data.some(row => row?.index !== undefined);
        const ordered = new Array<number[]>(chunk.length);
        for (const [i, row] of data.data.entries()) {
          const index = indexed ? row?.index : i;
          if (
            index === undefined ||
            !Number.isInteger(index) ||
            index < 0 ||
            index >= chunk.length ||
            ordered[index]
          ) {
            throw new Error(
              `OpenAI embedBatch returned an invalid or duplicate index at offset ${offset + i}`,
            );
          }
          const emb = row?.embedding;
          if (!Array.isArray(emb)) {
            throw new Error(`OpenAI embedBatch response missing embedding at index ${offset + i}`);
          }
          ordered[index] = emb;
        }
        out.push(...ordered);
      } finally {
        clearTimeout(timer);
      }
    }

    return out;
  }

  vectorToBuffer(vector: number[]): Buffer {
    return Buffer.from(new Float32Array(vector).buffer);
  }

  bufferToVector(buffer: Buffer): number[] {
    return Array.from(new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4));
  }
}

// Minimal structural type for the transformers.js feature-extraction pipeline.
// The full type from @huggingface/transformers is heavy and version-coupled; we
// only ever call the pipeline and read `.data` (single input) or `.tolist()`
// (batched) off the returned tensor. The cast at the assignment site is the one
// trust boundary with the untyped library import.
type FeatureExtractionPipeline = (
  input: string | string[],
  options: { pooling: 'mean'; normalize: boolean },
) => Promise<{ data: Float32Array; tolist(): number[][] }>;

type PipelineFactory = (
  task: string,
  model: string,
  options?: Record<string, unknown>,
) => Promise<unknown>;

let modelLoads: Promise<unknown> = Promise.resolve();

/**
 * Loads a model with the library's own cache directory pointed at cacheDir.
 *
 * transformers.js drops the cache_dir option while it works out which files a
 * model needs. It then misses the cache and asks huggingface.co, so a fully
 * cached model still failed to load offline. env.cacheDir is the only setting
 * those lookups read.
 *
 * env is shared with everything else in the process that uses the library, so
 * the change lasts only for the load. Loads take turns: two at once could
 * otherwise put back each other's directory instead of the original.
 */
function withModelCache<T>(
  env: { cacheDir: string | null },
  cacheDir: string,
  load: () => Promise<T>,
): Promise<T> {
  const turn = modelLoads.then(async () => {
    const original = env.cacheDir;
    env.cacheDir = cacheDir;
    try {
      return await load();
    } finally {
      env.cacheDir = original;
    }
  });
  modelLoads = turn.catch(() => undefined);
  return turn;
}

export class LocalEmbeddingProvider implements EmbeddingProvider {
  model: string;
  dimensions: number;
  modelName: string;
  modelVersion: string;
  device: string;
  batchSize: number;
  pipelineFactory: PipelineFactory | null;
  _pipeline: FeatureExtractionPipeline | null;
  _readyPromise: Promise<void> | null;
  _actualDevice: string | null;

  constructor({
    model = 'Xenova/all-MiniLM-L6-v2',
    device = 'gpu',
    batchSize = 64,
    pipelineFactory = null,
  }: Partial<EmbeddingConfig> = {}) {
    this.model = model ?? 'Xenova/all-MiniLM-L6-v2';
    this.dimensions = 384;
    this.modelName = this.model;
    this.modelVersion = '1.0.0';
    this.device = device ?? 'gpu';
    this.batchSize = batchSize ?? 64;
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1)
      throw new RangeError('Local embedding batchSize must be a positive integer.');
    this.pipelineFactory = pipelineFactory ?? null;
    this._pipeline = null;
    this._readyPromise = null;
    this._actualDevice = null;
  }

  ready(): Promise<void> {
    if (!this._readyPromise) {
      this._readyPromise = (async () => {
        // Suppress per-session ONNX EP-assignment warnings. Per-session is the
        // safe scope: the log level in the transformers global env would also
        // apply to other consumers in the same process. AUDREY_ONNX_VERBOSE=1 opts out.
        const verbose = process.env.AUDREY_ONNX_VERBOSE === '1';
        const sessionOptions = verbose ? undefined : { logSeverityLevel: 3 };
        const cacheDir =
          process.env.AUDREY_MODEL_CACHE_DIR ||
          join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'audrey', 'models');
        let pipeline: PipelineFactory;
        if (this.pipelineFactory) {
          pipeline = this.pipelineFactory;
        } else {
          const tx = await import('@huggingface/transformers');
          const load = tx.pipeline as unknown as PipelineFactory;
          pipeline = (...args) => withModelCache(tx.env, cacheDir, () => load(...args));
        }
        // Transformers 4 expands "gpu" to both DirectML and WebGPU on Windows,
        // but ONNX Runtime cannot combine DirectML with another GPU provider.
        const device = this.device === 'gpu' && process.platform === 'win32' ? 'dml' : this.device;
        try {
          this._pipeline = (await pipeline('feature-extraction', this.model, {
            dtype: 'fp32',
            device,
            cache_dir: cacheDir,
            ...(sessionOptions ? { session_options: sessionOptions } : {}),
          })) as FeatureExtractionPipeline;
          this._actualDevice = device;
        } catch {
          this._pipeline = (await pipeline('feature-extraction', this.model, {
            dtype: 'fp32',
            device: 'cpu',
            cache_dir: cacheDir,
            ...(sessionOptions ? { session_options: sessionOptions } : {}),
          })) as FeatureExtractionPipeline;
          this._actualDevice = 'cpu';
        }
      })().catch(error => {
        this._readyPromise = null;
        this._pipeline = null;
        this._actualDevice = null;
        throw error;
      });
    }
    return this._readyPromise;
  }

  async embed(text: string): Promise<number[]> {
    await this.ready();
    const output = await this._pipeline!(text, { pooling: 'mean', normalize: true });
    return Array.from(output.data);
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    await this.ready();
    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const chunk = texts.slice(i, i + this.batchSize);
      const output = await this._pipeline!(chunk, { pooling: 'mean', normalize: true });
      const vectors = output.tolist();
      if (vectors.length !== chunk.length)
        throw new Error(
          `Local embedBatch returned ${vectors.length} embeddings for ${chunk.length} inputs`,
        );
      results.push(...vectors);
    }
    return results;
  }

  vectorToBuffer(vector: number[]): Buffer {
    return Buffer.from(new Float32Array(vector).buffer);
  }

  bufferToVector(buffer: Buffer): number[] {
    return Array.from(new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4));
  }
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  apiKey: string | undefined;
  model: string;
  dimensions: number;
  timeout: number;
  modelName: string;
  modelVersion: string;

  constructor({
    apiKey,
    model = 'gemini-embedding-001',
    timeout = 30000,
  }: Partial<EmbeddingConfig> = {}) {
    this.apiKey = apiKey || process.env.GOOGLE_API_KEY;
    this.model = model ?? 'gemini-embedding-001';
    this.dimensions = 3072;
    this.timeout = timeout ?? 30000;
    this.modelName = this.model;
    this.modelVersion = 'latest';
  }

  async embed(text: string): Promise<number[]> {
    requireApiKey(this.apiKey, 'Gemini embedding', 'GOOGLE_API_KEY');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:embedContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
          body: JSON.stringify({ model: `models/${this.model}`, content: { parts: [{ text }] } }),
          signal: controller.signal,
        },
      );
      if (!response.ok)
        throw new Error(`Gemini embedding failed: ${await describeHttpError(response)}`);
      const data = (await response.json()) as { embedding: { values: number[] } };
      return data.embedding.values;
    } finally {
      clearTimeout(timer);
    }
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    requireApiKey(this.apiKey, 'Gemini embedding', 'GOOGLE_API_KEY');
    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += 100) {
      const chunk = texts.slice(i, i + 100);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeout);
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:batchEmbedContents`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
            body: JSON.stringify({
              requests: chunk.map(text => ({
                model: `models/${this.model}`,
                content: { parts: [{ text }] },
              })),
            }),
            signal: controller.signal,
          },
        );
        if (!response.ok)
          throw new Error(`Gemini batch embedding failed: ${await describeHttpError(response)}`);
        const data = (await response.json()) as { embeddings: { values: number[] }[] };
        if (!Array.isArray(data.embeddings) || data.embeddings.length !== chunk.length) {
          throw new Error(
            `Gemini embedBatch returned ${data.embeddings?.length ?? 0} embeddings for ${chunk.length} inputs`,
          );
        }
        results.push(...data.embeddings.map(e => e.values));
      } finally {
        clearTimeout(timer);
      }
    }
    return results;
  }

  vectorToBuffer(vector: number[]): Buffer {
    return Buffer.from(new Float32Array(vector).buffer);
  }

  bufferToVector(buffer: Buffer): number[] {
    return Array.from(new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4));
  }
}

export function createEmbeddingProvider(config: EmbeddingConfig): EmbeddingProvider {
  switch (config.provider) {
    case 'mock':
      return new MockEmbeddingProvider(config);
    case 'openai':
      return new OpenAIEmbeddingProvider(config);
    case 'local':
      return new LocalEmbeddingProvider(config);
    case 'gemini':
      return new GeminiEmbeddingProvider(config);
    default:
      throw new Error(
        `Unknown embedding provider: ${(config as { provider: string }).provider}. Valid: mock, openai, local, gemini`,
      );
  }
}
