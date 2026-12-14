import { isDeepStrictEqual } from 'node:util';
import type Database from './sqlite.js';
import type { LLMProvider, TruthResolution } from './types.js';
import { refreshVectorRow } from './db.js';
import { buildContextResolutionPrompt } from './prompts.js';
import { safeJsonParse } from './utils.js';

const TRUTH_RESOLUTIONS = new Set<TruthResolution['resolution']>([
  'a_wins',
  'b_wins',
  'context_dependent',
]);

function validateTruthResolution(raw: unknown): TruthResolution {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid truth resolution: expected an object');
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.resolution !== 'string' ||
    !TRUTH_RESOLUTIONS.has(record.resolution as TruthResolution['resolution'])
  ) {
    throw new Error(
      'Invalid truth resolution: resolution must be a_wins, b_wins, or context_dependent',
    );
  }
  if (typeof record.explanation !== 'string' || !record.explanation.trim()) {
    throw new Error('Invalid truth resolution: explanation must be a non-empty string');
  }
  if (
    record.conditions !== undefined &&
    record.conditions !== null &&
    (typeof record.conditions !== 'object' || Array.isArray(record.conditions))
  ) {
    throw new Error('Invalid truth resolution: conditions must be an object or null when provided');
  }
  if (
    record.resolution === 'context_dependent' &&
    (!record.conditions ||
      typeof record.conditions !== 'object' ||
      Array.isArray(record.conditions) ||
      Object.keys(record.conditions).length === 0)
  ) {
    throw new Error(
      'Invalid truth resolution: context_dependent requires a non-empty conditions object',
    );
  }

  const result: TruthResolution = {
    resolution: record.resolution as TruthResolution['resolution'],
    explanation: record.explanation.trim(),
  };
  if (record.conditions !== undefined && record.conditions !== null) {
    result.conditions = record.conditions as Record<string, unknown>;
  }
  return result;
}

interface Contradiction {
  claim_a_id: string;
  claim_a_type: string;
  claim_b_id: string;
  claim_b_type: string;
  resolution: string | null;
}

interface Claim {
  id: string;
  type: 'semantic' | 'episodic';
  content: string;
  private: number;
  state: string | null;
  conditions: string | null;
}

function readClaims(db: Database, id: string, agent: string) {
  const contradiction = db.prepare('SELECT * FROM contradictions WHERE id = ?').get(id) as
    Contradiction | undefined;
  if (!contradiction) return null;
  const { claim_a_id: a, claim_a_type: typeA, claim_b_id: b, claim_b_type: typeB } = contradiction;
  const previous = safeJsonParse<TruthResolution | null>(contradiction.resolution, null);
  // Reconsidering a previous verdict can restore its loser. It must never
  // restore an unrelated correction, a forgotten row, or a rolled-back run.
  const read = (claimId: string, type: string, previousWinner?: string): Claim | undefined => {
    if (type !== 'episodic' && type !== 'semantic') return;
    const sql =
      type === 'semantic'
        ? 'SELECT id, content, "private", state, conditions FROM semantics WHERE id = ? AND agent = ?'
        : 'SELECT id, content, "private", superseded_by AS state, NULL AS conditions FROM episodes WHERE id = ? AND agent = ?';
    const row = db.prepare(sql).get(claimId, agent) as Omit<Claim, 'type'> | undefined;
    if (!row) return;
    if (type === 'episodic' && row.state !== null && row.state !== previousWinner) return;
    if (
      type === 'semantic' &&
      (row.state === 'rolled_back' || (row.state === 'superseded' && !previousWinner))
    )
      return;
    return { ...row, type };
  };
  const left = read(a, typeA, previous?.resolution === 'b_wins' ? b : undefined);
  const right = read(b, typeB, previous?.resolution === 'a_wins' ? a : undefined);
  return left && right ? { contradiction, left, right } : null;
}

function applyVerdict(
  db: Database,
  claim: Claim,
  winner: Claim | undefined,
  conditions: string | null,
): void {
  const loses = winner && winner.id !== claim.id;
  if (claim.type === 'semantic') {
    const state = !winner ? 'context_dependent' : loses ? 'superseded' : 'active';
    db.prepare('UPDATE semantics SET state = ?, conditions = ? WHERE id = ?').run(
      state,
      winner ? null : conditions,
      claim.id,
    );
    refreshVectorRow(db, 'semantics', claim.id);
  } else {
    db.prepare('UPDATE episodes SET superseded_by = ? WHERE id = ?').run(
      loses ? winner.id : null,
      claim.id,
    );
    refreshVectorRow(db, 'episodes', claim.id);
  }
}

export async function resolveContradiction(
  db: Database,
  provider: LLMProvider,
  id: string,
  agent: string,
): Promise<TruthResolution> {
  const snapshot = db.transaction(() => readClaims(db, id, agent))();
  if (!snapshot) throw new Error(`Contradiction not found: ${id}`);
  const { left, right } = snapshot;
  if (left.private || right.private) {
    throw new Error(
      'resolveTruth: a claim in this contradiction is private and cannot be sent to the LLM provider',
    );
  }
  const messages = buildContextResolutionPrompt(left.content, right.content);
  const result = validateTruthResolution(await provider.json(messages));

  // A purge, a correction, or a competing verdict can land during the LLM
  // call. Check the entire decision input again under the write lock.
  db.transaction(() => {
    if (!isDeepStrictEqual(snapshot, readClaims(db, id, agent))) {
      throw new Error(
        'Contradiction or claims changed during resolution; retry with current evidence',
      );
    }
    const winner =
      result.resolution === 'a_wins' ? left : result.resolution === 'b_wins' ? right : undefined;
    const conditions = result.conditions ? JSON.stringify(result.conditions) : null;
    applyVerdict(db, left, winner, conditions);
    applyVerdict(db, right, winner, conditions);
    db.prepare(
      'UPDATE contradictions SET state = ?, resolution = ?, resolved_at = ? WHERE id = ?',
    ).run(
      winner ? 'resolved' : 'context_dependent',
      JSON.stringify(result),
      new Date().toISOString(),
      id,
    );
  }).immediate();
  return result;
}
