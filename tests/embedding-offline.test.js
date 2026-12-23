import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '@huggingface/transformers';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalEmbeddingProvider } from '../dist/src/embedding.js';

const DIMENSIONS = 384;
const VOCAB = ['[PAD]', '[UNK]', '[CLS]', '[SEP]', '[MASK]', 'hello', 'world'];

// Just enough protobuf to write an ONNX file by hand.
function varint(value) {
  const bytes = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) return Buffer.from([...bytes, rest]);
    bytes.push((rest % 128) | 128);
  }
}
const number = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const bytes = (field, ...parts) => {
  const body = Buffer.concat(parts.map(part => Buffer.from(part)));
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
};

/** A model with one operation: look every token id up in a table of vectors. */
function tinyEncoder() {
  const FLOAT = 1;
  const INT64 = 7;
  const table = Float32Array.from({ length: VOCAB.length * DIMENSIONS }, (_, i) => Math.sin(i + 1));
  const value = (field, name, type, axes) =>
    bytes(
      field,
      bytes(1, name),
      bytes(2, bytes(1, number(1, type), bytes(2, ...axes.map(axis => bytes(1, bytes(2, axis)))))),
    );
  const graph = [
    bytes(
      1,
      bytes(1, 'table'),
      bytes(1, 'input_ids'),
      bytes(2, 'last_hidden_state'),
      bytes(4, 'Gather'),
    ),
    bytes(2, 'tiny'),
    bytes(
      5,
      number(1, VOCAB.length),
      number(1, DIMENSIONS),
      number(2, FLOAT),
      bytes(8, 'table'),
      bytes(9, Buffer.from(table.buffer)),
    ),
    value(11, 'input_ids', INT64, ['batch', 'tokens']),
    value(12, 'last_hidden_state', FLOAT, ['batch', 'tokens', 'width']),
  ];
  return Buffer.concat([number(1, 8), bytes(7, ...graph), bytes(8, bytes(1, ''), number(2, 13))]);
}

function cacheModel(cacheDir, model) {
  const root = join(cacheDir, model);
  mkdirSync(join(root, 'onnx'), { recursive: true });
  const special = VOCAB.slice(0, 5).map((content, id) => ({
    id,
    content,
    single_word: false,
    lstrip: false,
    rstrip: false,
    normalized: false,
    special: true,
  }));
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({ model_type: 'bert', architectures: ['BertModel'], hidden_size: DIMENSIONS }),
  );
  writeFileSync(
    join(root, 'tokenizer_config.json'),
    JSON.stringify({
      tokenizer_class: 'BertTokenizer',
      do_lower_case: true,
      model_max_length: 16,
      pad_token: '[PAD]',
      unk_token: '[UNK]',
      cls_token: '[CLS]',
      sep_token: '[SEP]',
      mask_token: '[MASK]',
    }),
  );
  writeFileSync(
    join(root, 'tokenizer.json'),
    JSON.stringify({
      version: '1.0',
      truncation: null,
      padding: null,
      added_tokens: special,
      normalizer: { type: 'BertNormalizer', clean_text: true, lowercase: true },
      pre_tokenizer: { type: 'BertPreTokenizer' },
      post_processor: null,
      decoder: { type: 'WordPiece', prefix: '##', cleanup: true },
      model: {
        type: 'WordPiece',
        unk_token: '[UNK]',
        continuing_subword_prefix: '##',
        max_input_chars_per_word: 100,
        vocab: Object.fromEntries(VOCAB.map((token, id) => [token, id])),
      },
    }),
  );
  writeFileSync(join(root, 'onnx', 'model.onnx'), tinyEncoder());
}

// The library remembers file lookups by model name for the life of the
// process, so every test loads a model of its own.
describe('local embeddings with the network unavailable', () => {
  const libraryCacheDir = env.cacheDir;
  const libraryFetch = env.fetch;
  let directory;
  let request;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'audrey-offline-'));
    request = vi.fn(url => Promise.reject(new TypeError(`fetch failed: ${url}`)));
    env.fetch = request;
    vi.stubGlobal('fetch', request);
  });

  afterEach(() => {
    env.fetch = libraryFetch;
    env.cacheDir = libraryCacheDir;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it('loads a cached model from AUDREY_MODEL_CACHE_DIR without a request', async () => {
    vi.stubEnv('AUDREY_MODEL_CACHE_DIR', directory);
    cacheModel(directory, 'tiny/configured');

    const provider = new LocalEmbeddingProvider({ model: 'tiny/configured', device: 'cpu' });
    const vector = await provider.embed('hello world');

    expect(request).not.toHaveBeenCalled();
    expect(vector).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...vector)).toBeCloseTo(1, 5);
    expect(await provider.embed('hello')).not.toEqual(vector);
  });

  it('loads a cached model from the default cache without a request', async () => {
    vi.stubEnv('AUDREY_MODEL_CACHE_DIR', '');
    vi.stubEnv('XDG_CACHE_HOME', directory);
    cacheModel(join(directory, 'audrey', 'models'), 'tiny/default');

    const provider = new LocalEmbeddingProvider({ model: 'tiny/default', device: 'cpu' });

    expect(await provider.embed('hello')).toHaveLength(DIMENSIONS);
    expect(request).not.toHaveBeenCalled();
  });

  it("leaves the library's own cache directory as it was", async () => {
    const otherDirectory = join(directory, 'other');
    cacheModel(directory, 'tiny/first');
    cacheModel(otherDirectory, 'tiny/second');

    vi.stubEnv('AUDREY_MODEL_CACHE_DIR', directory);
    const first = new LocalEmbeddingProvider({ model: 'tiny/first', device: 'cpu' }).ready();
    vi.stubEnv('AUDREY_MODEL_CACHE_DIR', otherDirectory);
    const second = new LocalEmbeddingProvider({ model: 'tiny/second', device: 'cpu' }).ready();
    await Promise.all([first, second]);
    expect(env.cacheDir).toBe(libraryCacheDir);
    expect(request).not.toHaveBeenCalled();

    const missing = new LocalEmbeddingProvider({ model: 'tiny/missing', device: 'cpu' });
    await expect(missing.ready()).rejects.toThrow();
    expect(env.cacheDir).toBe(libraryCacheDir);
  });
});
