import { createHash } from 'node:crypto';
import { insertFTSProcedure } from '../../dist/src/fts.js';

const DIMENSIONS = 384;

// Similarity here is shared vocabulary, so a test can decide how close two
// texts are by the words it gives them. The constant keeps a blank text from
// becoming a zero vector.
export function wordVector(text) {
  const vector = new Array(DIMENSIONS).fill(0);
  vector[0] = 0.05;
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    vector[1 + (createHash('sha256').update(word).digest().readUInt16LE(0) % 383)] += 1;
  }
  const length = Math.hypot(...vector);
  return vector.map(value => value / length);
}

/** Pass as embedding.pipelineFactory with the local provider. */
export async function wordPipeline() {
  return async input =>
    Array.isArray(input)
      ? { tolist: () => input.map(wordVector) }
      : { data: Float32Array.from(wordVector(input)) };
}

/** A distilled procedure with no recorded outcome, which scores confidence 1. */
export function confidentProcedure(audrey, id, content) {
  const vector = audrey.embeddingProvider.vectorToBuffer(wordVector(content));
  const now = new Date().toISOString();
  audrey.db
    .prepare(
      `INSERT INTO procedures (id, content, agent, embedding, state, salience, retrieval_count,
         last_reinforced_at, created_at) VALUES (?, ?, ?, ?, 'active', 1, 500, ?, ?)`,
    )
    .run(id, content, audrey.agent, vector, now, now);
  audrey.db
    .prepare('INSERT INTO vec_procedures (id, agent, embedding, state) VALUES (?, ?, ?, ?)')
    .run(id, audrey.agent, vector, 'active');
  insertFTSProcedure(audrey.db, id, content);
  return id;
}
