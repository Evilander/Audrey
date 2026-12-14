import Database from './sqlite.js';
import type { EmbeddingProvider, ReembedCounts } from './types.js';
import { dropVec0Tables, createVec0Tables, refreshVectorRow } from './db.js';
import { embedRows } from './embedding.js';

interface MigrateRow {
  id: string;
  content: string;
}

function storedDimensions(db: Database): number | undefined {
  const row = db.prepare("SELECT value FROM audrey_config WHERE key = 'dimensions'").get() as
    { value: string } | undefined;
  return row ? Number(row.value) : undefined;
}

export async function reembedAll(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  { dropAndRecreate = false }: { dropAndRecreate?: boolean } = {},
): Promise<ReembedCounts> {
  // Take one read snapshot, but never hold a SQLite lock across provider calls.
  const { dimensions, batches } = db.transaction(() => ({
    dimensions: storedDimensions(db),
    batches: (['episodes', 'semantics', 'procedures'] as const).map(table => ({
      table,
      rows: db.prepare(`SELECT id, content FROM ${table}`).all() as MigrateRow[],
      vectors: [] as number[][],
    })),
  }))();
  for (const batch of batches) {
    batch.vectors = await embedRows(embeddingProvider, batch.rows, `reembedAll: ${batch.table}`);
  }

  // Embedding can be slow. Recheck row existence and content under the writer
  // lock before committing, then derive index metadata from the current row.
  const writeTx = db.transaction(() => {
    if (
      storedDimensions(db) !== dimensions ||
      (!dropAndRecreate && dimensions !== undefined && dimensions !== embeddingProvider.dimensions)
    ) {
      throw new Error(
        'Embedding dimensions changed during re-embedding; retry with the current provider',
      );
    }
    const counts: ReembedCounts = { episodes: 0, semantics: 0, procedures: 0 };
    if (dropAndRecreate) {
      // Refuse to drop an index when a concurrent writer added or edited rows
      // that this embedding batch did not cover.
      for (const { table, rows } of batches) {
        const snapshot = new Map(rows.map(row => [row.id, row.content]));
        const current = db.prepare(`SELECT id, content FROM ${table}`).all() as Array<{
          id: string;
          content: string;
        }>;
        if (current.some(row => snapshot.get(row.id) !== row.content)) {
          throw new Error('Memories changed during re-embedding; retry before replacing the index');
        }
      }
      dropVec0Tables(db);
      createVec0Tables(db, embeddingProvider.dimensions);
      db.prepare("INSERT OR REPLACE INTO audrey_config (key, value) VALUES ('dimensions', ?)").run(
        String(embeddingProvider.dimensions),
      );
    }
    for (const { table, rows, vectors } of batches) {
      const update = db.prepare(
        `UPDATE ${table} SET embedding = ?, embedding_model = COALESCE(?, embedding_model), embedding_version = COALESCE(?, embedding_version) WHERE id = ? AND content = ?`,
      );
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const buffer = embeddingProvider.vectorToBuffer(vectors[i]!);
        const changed = update.run(
          buffer,
          embeddingProvider.modelName ?? null,
          embeddingProvider.modelVersion ?? null,
          row.id,
          row.content,
        ).changes;
        if (changed) {
          refreshVectorRow(db, table, row.id);
          counts[table]++;
        }
      }
    }
    return counts;
  });
  return writeTx.immediate();
}
