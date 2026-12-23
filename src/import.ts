import { isAbsolute } from 'node:path';
import { extractAnchorCandidates } from './grounding.js';
import Database from './sqlite.js';
import { z } from 'zod';
import type { EmbeddingProvider } from './types.js';
import { insertFTSEpisode, insertFTSSemantic, insertFTSProcedure } from './fts.js';
import { sourceReliability } from './confidence.js';
import { requireAgent } from './utils.js';
import { redact, redactJson } from './redact.js';
import { stripReservedTrustKeys } from './trust.js';
import { restorePromotionLedger } from './events.js';
import { embedRows } from './embedding.js';
import { isToolFailureEvidence, TOOL_FAILURE_PROVENANCE } from './consolidate.js';

const sourceSchema = z.enum([
  'direct-observation',
  'told-by-user',
  'tool-result',
  'inference',
  'model-generated',
]);

const memoryStateSchema = z.enum([
  'active',
  'disputed',
  'superseded',
  'context_dependent',
  'dormant',
  'rolled_back',
]);

const idSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'id must use stable memory-id characters');
const optionalIdSchema = idSchema.nullable().optional();
// A snapshot is restored by an operator who already holds it in memory, so no
// row or byte cap applies here. The shape is still validated, embedding is
// batched below, and every import surface is admin-gated.
const contentSchema = z.string().min(1);
const optionalTextSchema = z.string().nullable().optional();
// A timestamp a caller supplies is load-bearing: it drives decay half-lives,
// retention sweeps, and the legacy-trust cutoff. The old shape accepted any
// string up to 64 characters, so "not-a-date" parsed fine and then poisoned
// every date computation downstream as NaN.
const isoLikeStringSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(value => !Number.isNaN(Date.parse(value)), 'must be a parseable timestamp');
const countSchema = z.number().int().nonnegative();
const scoreSchema = z.number().finite().min(0).max(1);
const jsonObjectSchema = z.record(z.string(), z.unknown());
const stringArraySchema = z.array(z.string());

const exportedEpisodeSchema = z.object({
  id: idSchema,
  content: contentSchema,
  source: sourceSchema,
  agent: z.string().min(1).max(128).optional(),
  source_reliability: scoreSchema.optional(),
  salience: scoreSchema.optional(),
  context: jsonObjectSchema.nullable().optional(),
  affect: jsonObjectSchema.nullable().optional(),
  tags: stringArraySchema.nullable().optional(),
  causal_trigger: optionalTextSchema,
  causal_consequence: optionalTextSchema,
  created_at: isoLikeStringSchema,
  embedding_model: optionalTextSchema,
  embedding_version: optionalTextSchema,
  supersedes: optionalIdSchema,
  superseded_by: optionalIdSchema,
  consolidated: z.union([z.literal(0), z.literal(1)]).optional(),
  private: z.union([z.literal(0), z.literal(1)]).optional(),
  usage_count: countSchema.optional(),
  last_used_at: optionalTextSchema,
});

const exportedSemanticSchema = z.object({
  id: idSchema,
  content: contentSchema,
  agent: z.string().min(1).max(128).optional(),
  state: memoryStateSchema,
  conditions: optionalTextSchema,
  evidence_episode_ids: stringArraySchema.optional(),
  evidence_count: countSchema.optional(),
  supporting_count: countSchema.optional(),
  contradicting_count: countSchema.optional(),
  source_type_diversity: countSchema.optional(),
  consolidation_checkpoint: optionalTextSchema,
  embedding_model: optionalTextSchema,
  embedding_version: optionalTextSchema,
  consolidation_model: optionalTextSchema,
  consolidation_prompt_hash: optionalTextSchema,
  created_at: isoLikeStringSchema,
  last_reinforced_at: optionalTextSchema,
  retrieval_count: countSchema.optional(),
  challenge_count: countSchema.optional(),
  interference_count: countSchema.optional(),
  salience: scoreSchema.optional(),
  private: z.union([z.literal(0), z.literal(1)]).optional(),
  usage_count: countSchema.optional(),
  last_used_at: optionalTextSchema,
  derived_from: optionalTextSchema,
});

const exportedProcedureSchema = z.object({
  id: idSchema,
  content: contentSchema,
  agent: z.string().min(1).max(128).optional(),
  state: memoryStateSchema,
  trigger_conditions: optionalTextSchema,
  evidence_episode_ids: stringArraySchema.optional(),
  success_count: countSchema.optional(),
  failure_count: countSchema.optional(),
  embedding_model: optionalTextSchema,
  embedding_version: optionalTextSchema,
  created_at: isoLikeStringSchema,
  last_reinforced_at: optionalTextSchema,
  retrieval_count: countSchema.optional(),
  interference_count: countSchema.optional(),
  salience: scoreSchema.optional(),
  private: z.union([z.literal(0), z.literal(1)]).optional(),
  usage_count: countSchema.optional(),
  last_used_at: optionalTextSchema,
  derived_from: optionalTextSchema,
});

const exportedCausalLinkSchema = z.object({
  id: idSchema,
  cause_id: idSchema,
  effect_id: idSchema,
  link_type: z.enum(['causal', 'correlational', 'temporal']).optional(),
  mechanism: optionalTextSchema,
  confidence: scoreSchema.nullable().optional(),
  evidence_count: countSchema.optional(),
  created_at: isoLikeStringSchema,
});

const exportedContradictionSchema = z.object({
  id: idSchema,
  claim_a_id: idSchema,
  claim_a_type: z.string().min(1).max(64),
  claim_b_id: idSchema,
  claim_b_type: z.string().min(1).max(64),
  state: z.enum(['open', 'resolved', 'context_dependent', 'reopened']),
  resolution: optionalTextSchema,
  resolved_at: optionalTextSchema,
  reopened_at: optionalTextSchema,
  reopen_evidence_id: optionalIdSchema,
  created_at: isoLikeStringSchema,
});

const rollbackDataSchema = z.object({
  version: z.literal(1),
  commitSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  changes: z.array(
    z.object({
      id: idSchema,
      type: z.enum(['semantic', 'procedural']),
      created: z.boolean(),
      addedEvidence: stringArraySchema,
      previousReinforcedAt: isoLikeStringSchema.nullable().optional(),
      writtenReinforcedAt: isoLikeStringSchema.nullable().optional(),
    }),
  ),
});

const memoryAnchorSchema = z
  .object({
    id: idSchema,
    memory_id: idSchema,
    memory_type: z.enum(['episodic', 'semantic', 'procedural']),
    agent: z.string().min(1).max(128),
    project_root: z
      .string()
      .min(1)
      .max(4096)
      .refine(
        value => !value.includes('\0') && (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)),
        'anchor root must be absolute',
      ),
    kind: z.enum(['path', 'npm_script']),
    value: z.string().min(1).max(4096),
    state: z.enum(['intact', 'broken']),
    created_at: isoLikeStringSchema,
    last_verified_at: isoLikeStringSchema.nullable().optional(),
    last_checked_at: isoLikeStringSchema.nullable().optional(),
    broken_at: isoLikeStringSchema.nullable().optional(),
  })
  .refine(
    anchor =>
      anchor.kind === 'npm_script'
        ? /^[a-zA-Z][\w:.-]{0,63}$/.test(anchor.value)
        : !isAbsolute(anchor.value) &&
          !/^[A-Za-z]:/.test(anchor.value) &&
          !anchor.value.includes('\0') &&
          !anchor.value.split(/[\\/]/).some(part => ['..', '.git', 'node_modules'].includes(part)),
    'unsafe anchor value',
  );

const exportedConsolidationRunSchema = z.object({
  rollback_data: rollbackDataSchema.nullable().optional(),
  id: idSchema,
  checkpoint_cursor: optionalTextSchema,
  input_episode_ids: stringArraySchema.optional(),
  output_memory_ids: stringArraySchema.optional(),
  confidence_deltas: jsonObjectSchema.nullable().optional(),
  consolidation_model: optionalTextSchema,
  consolidation_prompt_hash: optionalTextSchema,
  started_at: optionalTextSchema,
  completed_at: optionalTextSchema,
  status: z.enum(['running', 'completed', 'failed', 'rolled_back']),
});

const exportedConsolidationMetricSchema = z.object({
  id: idSchema,
  run_id: idSchema,
  min_cluster_size: countSchema,
  similarity_threshold: scoreSchema,
  episodes_evaluated: countSchema,
  clusters_found: countSchema,
  principles_extracted: countSchema,
  created_at: isoLikeStringSchema,
});

const exportedMemoryEventSchema = z.object({
  id: idSchema,
  session_id: optionalTextSchema,
  event_type: z.string().min(1).max(128),
  source: z.string().min(1).max(256),
  actor_agent: optionalTextSchema,
  tool_name: optionalTextSchema,
  input_hash: optionalTextSchema,
  output_hash: optionalTextSchema,
  outcome: z.enum(['succeeded', 'failed', 'blocked', 'skipped', 'unknown']).nullable().optional(),
  error_summary: optionalTextSchema,
  cwd: optionalTextSchema,
  file_fingerprints: optionalTextSchema,
  redaction_state: z.enum(['unreviewed', 'redacted', 'clean', 'quarantined']).nullable().optional(),
  action_key: z
    .string()
    .regex(/^[a-f0-9]{64}$/, 'action_key must be 64 lowercase hexadecimal characters')
    .nullable()
    .optional(),
  hook_host: optionalTextSchema,
  hook_tool_use_id: optionalTextSchema,
  receipt_id: optionalTextSchema,
  metadata: optionalTextSchema,
  created_at: isoLikeStringSchema,
});

const memoryDeletionSchema = z.object({
  id: idSchema,
  memory_id: idSchema,
  memory_type: z.enum(['episodic', 'semantic', 'procedural']),
  agent: z.string().min(1).max(128),
  kind: z.enum(['forget', 'purge']),
  cause_id: optionalIdSchema,
  events_cleared: countSchema,
  deleted_at: isoLikeStringSchema,
});

export const importSnapshotSchema = z.object({
  formatVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  memoryAnchors: z.array(memoryAnchorSchema).optional(),
  memoryDeletions: z.array(memoryDeletionSchema).optional(),
  version: z.string().min(1).max(64),
  exportedAt: isoLikeStringSchema.optional(),
  episodes: z.array(exportedEpisodeSchema),
  semantics: z.array(exportedSemanticSchema).optional(),
  procedures: z.array(exportedProcedureSchema).optional(),
  causalLinks: z.array(exportedCausalLinkSchema).optional(),
  contradictions: z.array(exportedContradictionSchema).optional(),
  consolidationRuns: z.array(exportedConsolidationRunSchema).optional(),
  consolidationMetrics: z.array(exportedConsolidationMetricSchema).optional(),
  memoryEvents: z.array(exportedMemoryEventSchema).optional(),
  config: z.record(z.string(), z.string()).optional(),
});

type ImportSnapshot = z.infer<typeof importSnapshotSchema>;

function jsonOrNull(value: unknown): string | null {
  return value == null ? null : JSON.stringify(value);
}

function indexedValueFromMetadata(metadata: string | null | undefined, key: string): string | null {
  if (!metadata) return null;
  try {
    const parsed = JSON.parse(metadata) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const value = (parsed as Record<string, unknown>)[key];
    return typeof value === 'string' && value.trim().length > 0 ? value : null;
  } catch {
    return null;
  }
}

function actionKeyFromMetadata(metadata: string | null | undefined): string | null {
  const actionKey = indexedValueFromMetadata(metadata, 'audrey_guard_action_key');
  return actionKey && /^[a-f0-9]{64}$/.test(actionKey) ? actionKey : null;
}

export function isDatabaseEmpty(db: Database): boolean {
  const tables = [
    'episodes',
    'semantics',
    'procedures',
    'causal_links',
    'contradictions',
    'consolidation_runs',
    'consolidation_metrics',
    'memory_events',
    'memory_anchors',
  ];

  return tables.every(table => !db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get());
}

// Forget, anchors and links look up memories by id alone. A collision across
// tables would make those operations affect a different memory after restore.
function validateMemoryIds({ episodes, semantics = [], procedures = [] }: ImportSnapshot): void {
  const ids = new Set<string>();
  for (const rows of [episodes, semantics, procedures]) {
    for (const { id } of rows) {
      if (ids.has(id)) throw new Error(`Duplicate memory id in snapshot: ${id}`);
      ids.add(id);
    }
  }
  const byId = new Map(episodes.map(episode => [episode.id, episode]));
  const checked = new Set<string>();
  for (const episode of episodes) {
    if (!episode.supersedes || checked.has(episode.id)) continue;
    const chain = new Set<string>();
    let current = episode;
    while (current.supersedes && !checked.has(current.id)) {
      if (chain.has(current.id)) throw new Error('Cycle in snapshot supersedes chain');
      chain.add(current.id);
      const prior = byId.get(current.supersedes);
      if (
        !prior ||
        requireAgent(prior.agent, 'default') !== requireAgent(current.agent, 'default')
      ) {
        throw new Error('supersedes must identify an episode owned by the acting agent');
      }
      current = prior;
    }
    for (const id of chain) checked.add(id);
  }
}

/**
 * A snapshot is a file someone handed us, so import is an untrusted
 * ingestion boundary exactly like the MCP, HTTP and CLI encode paths — and
 * it has to enforce the same two invariants they do.
 *
 * Redaction: every other writer filters through redact() before a row
 * lands, and import did not, so a snapshot's contents were stored verbatim
 * and embedded verbatim. Sanitizing happens here, before embedBatch, so the
 * vector cannot encode a secret the stored row scrubbed. Re-redacting
 * content that a current Audrey already redacted on the way out is a no-op;
 * the pass only bites on pre-firewall exports and hand-crafted payloads.
 *
 * Trust: TRUST_CONTEXT_KEY is the marker that separates a memory Autopilot
 * captured in-process from one that merely claims a trusted source, and it
 * is stripped at every other boundary. Import skipping the strip meant a
 * crafted snapshot could hand itself verified control-memory trust and
 * escalate straight into Guard's must-follow set.
 *
 * A trusted-source memory whose timestamp predates LEGACY_TRUST_CUTOFF_ISO
 * still resolves to 'legacy' trust after this pass. That is deliberate:
 * restoring your own older backup has to keep working, and legacy trust
 * carries a lower severity than verified. Admin gating remains the control
 * for snapshots of unknown provenance.
 */
function sanitizeImportedMemories(snapshot: ImportSnapshot): void {
  const cleanText = (value: string): string => redact(value).text;
  const cleanOptionalText = (value: string | null | undefined): string | null | undefined =>
    typeof value === 'string' ? cleanText(value) : value;
  const cleanObject = (
    value: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> | null | undefined => {
    if (value == null) return value;
    const stripped = stripReservedTrustKeys(value as Record<string, string>);
    return redactJson(stripped ?? {}).value as Record<string, unknown>;
  };
  // Metadata arrives as a JSON string. Sanitize the parsed structure (values
  // can nest) and strip reserved trust keys so a snapshot cannot smuggle
  // trust markers through event metadata; unparseable strings are treated as
  // plain text. Autopilot's indexed keys (action_key etc.) survive because
  // the redactor exempts bare identifiers, and the insert re-validates their
  // shape before using them anyway.
  const cleanJsonText = (value: string | null | undefined): string | null | undefined => {
    if (typeof value !== 'string') return value;
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const cleaned = cleanObject(parsed as Record<string, unknown>);
        return JSON.stringify(cleaned ?? {});
      }
      return JSON.stringify(redactJson(parsed).value);
    } catch {
      return cleanText(value);
    }
  };

  for (const episode of snapshot.episodes) {
    episode.content = cleanText(episode.content);
    episode.context = cleanObject(episode.context);
    episode.affect = cleanObject(episode.affect);
    episode.causal_trigger = cleanOptionalText(episode.causal_trigger);
    episode.causal_consequence = cleanOptionalText(episode.causal_consequence);
    if (episode.tags) episode.tags = episode.tags.map(tag => cleanText(tag));
  }
  for (const semantic of snapshot.semantics ?? []) {
    semantic.content = cleanText(semantic.content);
    semantic.conditions = cleanOptionalText(semantic.conditions);
  }
  for (const procedure of snapshot.procedures ?? []) {
    procedure.content = cleanText(procedure.content);
    procedure.trigger_conditions = cleanOptionalText(procedure.trigger_conditions);
  }
  // Memory events were inserted verbatim: error_summary carries raw tool
  // error text and metadata is caller-controlled JSON — both are the same
  // untrusted ingestion surface as episode content.
  for (const event of snapshot.memoryEvents ?? []) {
    event.error_summary = cleanOptionalText(event.error_summary);
    event.metadata = cleanJsonText(event.metadata);
  }
}

export async function importMemories(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  rawSnapshot: unknown,
): Promise<void> {
  // Fail fast before paying for embeddings. This is not the authoritative
  // check — see the re-check inside writeImport.
  if (!isDatabaseEmpty(db)) {
    throw new Error('Cannot import into a database that is not empty');
  }

  const snapshot: ImportSnapshot = importSnapshotSchema.parse(rawSnapshot);
  validateMemoryIds(snapshot);
  sanitizeImportedMemories(snapshot);
  const episodes = snapshot.episodes;
  const semantics = snapshot.semantics || [];
  const procedures = snapshot.procedures || [];
  const causalLinks = snapshot.causalLinks || [];
  const contradictions = snapshot.contradictions || [];
  const consolidationRuns = snapshot.consolidationRuns || [];
  const consolidationMetrics = snapshot.consolidationMetrics || [];
  const memoryEvents = snapshot.memoryEvents || [];
  const memoryAnchors = snapshot.memoryAnchors || [];
  const memoryDeletions = snapshot.memoryDeletions || [];

  const privateEvidence = new Set(
    episodes.filter(episode => episode.private === 1).map(episode => episode.id),
  );
  const isPrivateDerived = (row: { private?: number; evidence_episode_ids?: string[] }): number =>
    row.private === 1 || row.evidence_episode_ids?.some(id => privateEvidence.has(id)) ? 1 : 0;

  // Read from the evidence as well as the field: snapshots from before the
  // field existed do not carry it, and an edited one could leave it out.
  const failureEvidence = new Map(
    episodes.map(({ id, source, tags }) => [
      id,
      isToolFailureEvidence({ source, tags: tags ?? [] }),
    ]),
  );
  const derivedFrom = (row: {
    derived_from?: string | null;
    evidence_episode_ids?: string[];
  }): string | null => {
    const known = (row.evidence_episode_ids ?? []).flatMap(id => failureEvidence.get(id) ?? []);
    return row.derived_from === TOOL_FAILURE_PROVENANCE ||
      (known.length > 0 && known.every(Boolean))
      ? TOOL_FAILURE_PROVENANCE
      : null;
  };

  const episodeVectors = await embedRows(embeddingProvider, episodes, 'Import episodes');
  const semanticVectors = await embedRows(embeddingProvider, semantics, 'Import semantics');
  const procedureVectors = await embedRows(embeddingProvider, procedures, 'Import procedures');

  const insertEpisode = db.prepare(`
    INSERT INTO episodes (id, content, embedding, source, agent, source_reliability, salience, context, affect, tags,
      causal_trigger, causal_consequence, created_at, embedding_model, embedding_version,
      supersedes, superseded_by, consolidated, "private", usage_count, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertVecEpisode = db.prepare(
    'INSERT INTO vec_episodes(id, agent, embedding, source, consolidated) VALUES (?, ?, ?, ?, ?)',
  );

  const insertSemantic = db.prepare(`
    INSERT INTO semantics (id, content, agent, embedding, state, conditions, evidence_episode_ids,
      evidence_count, supporting_count, contradicting_count, source_type_diversity,
      consolidation_checkpoint, embedding_model, embedding_version, consolidation_model,
      consolidation_prompt_hash, created_at, last_reinforced_at, retrieval_count, challenge_count,
      interference_count, salience, "private", usage_count, last_used_at, derived_from)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertVecSemantic = db.prepare(
    'INSERT INTO vec_semantics(id, agent, embedding, state) VALUES (?, ?, ?, ?)',
  );

  const insertProcedure = db.prepare(`
    INSERT INTO procedures (id, content, agent, embedding, state, trigger_conditions, evidence_episode_ids,
      success_count, failure_count, embedding_model, embedding_version, created_at, last_reinforced_at,
      retrieval_count, interference_count, salience, "private", usage_count, last_used_at, derived_from)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertVecProcedure = db.prepare(
    'INSERT INTO vec_procedures(id, agent, embedding, state) VALUES (?, ?, ?, ?)',
  );

  const insertCausalLink = db.prepare(`
    INSERT INTO causal_links (id, cause_id, effect_id, link_type, mechanism, confidence, evidence_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertContradiction = db.prepare(`
    INSERT INTO contradictions (id, claim_a_id, claim_a_type, claim_b_id, claim_b_type,
      state, resolution, resolved_at, reopened_at, reopen_evidence_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertConsolidationRun = db.prepare(`
    INSERT INTO consolidation_runs (id, checkpoint_cursor, input_episode_ids, output_memory_ids,
      confidence_deltas, consolidation_model, consolidation_prompt_hash, started_at, completed_at, status, rollback_data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertConsolidationMetric = db.prepare(`
    INSERT INTO consolidation_metrics (id, run_id, min_cluster_size, similarity_threshold,
      episodes_evaluated, clusters_found, principles_extracted, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertMemoryEvent = db.prepare(`
    INSERT INTO memory_events (
      id, session_id, event_type, source, actor_agent, tool_name,
      input_hash, output_hash, outcome, error_summary, cwd, file_fingerprints,
      redaction_state, action_key, hook_host, hook_tool_use_id, receipt_id,
      metadata, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const writeImport = db.transaction(() => {
    // Authoritative emptiness check. The one above runs before an await on
    // embedBatch, which can take seconds for a large snapshot; a concurrent
    // encode over the same connection during that window would otherwise
    // let foreign rows merge into live data and leave semantics pointing at
    // evidence episode ids from another store.
    if (!isDatabaseEmpty(db)) {
      throw new Error('Cannot import into a database that is not empty');
    }

    // Snapshots have no required row order. Link corrections only after every
    // episode exists, keeping the foreign key check inside the transaction.
    const linkCorrection = db.prepare('UPDATE episodes SET supersedes = ? WHERE id = ?');
    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i]!;
      const ownerAgent = requireAgent(ep.agent, 'default');
      const embeddingBuffer = embeddingProvider.vectorToBuffer(episodeVectors[i]!);
      insertEpisode.run(
        ep.id,
        ep.content,
        embeddingBuffer,
        ep.source,
        ownerAgent,
        ep.source_reliability ?? sourceReliability(ep.source),
        ep.salience ?? 0.5,
        jsonOrNull(ep.context ?? {}),
        jsonOrNull(ep.affect ?? {}),
        jsonOrNull(ep.tags),
        ep.causal_trigger ?? null,
        ep.causal_consequence ?? null,
        ep.created_at,
        embeddingProvider.modelName,
        embeddingProvider.modelVersion,
        null,
        ep.superseded_by ?? null,
        ep.consolidated ?? 0,
        ep.private ?? 0,
        ep.usage_count ?? 0,
        ep.last_used_at ?? null,
      );
      // The vec0 tables mirror live rows only (see db.ts liveRowClause).
      if (!ep.superseded_by) {
        insertVecEpisode.run(
          ep.id,
          ownerAgent,
          embeddingBuffer,
          ep.source,
          BigInt(ep.consolidated ?? 0),
        );
      }
      insertFTSEpisode(db, ep.id, ep.content, ep.tags ?? null);
    }

    for (const ep of episodes) {
      if (ep.supersedes) linkCorrection.run(ep.supersedes, ep.id);
    }

    for (let i = 0; i < semantics.length; i++) {
      const sem = semantics[i]!;
      const ownerAgent = requireAgent(sem.agent, 'default');
      const embeddingBuffer = embeddingProvider.vectorToBuffer(semanticVectors[i]!);
      insertSemantic.run(
        sem.id,
        sem.content,
        ownerAgent,
        embeddingBuffer,
        sem.state,
        sem.conditions ?? null,
        jsonOrNull(sem.evidence_episode_ids || []),
        sem.evidence_count ?? 0,
        sem.supporting_count ?? 0,
        sem.contradicting_count ?? 0,
        sem.source_type_diversity ?? 0,
        sem.consolidation_checkpoint ?? null,
        embeddingProvider.modelName,
        embeddingProvider.modelVersion,
        sem.consolidation_model ?? null,
        sem.consolidation_prompt_hash ?? null,
        sem.created_at,
        sem.last_reinforced_at ?? null,
        sem.retrieval_count ?? 0,
        sem.challenge_count ?? 0,
        sem.interference_count ?? 0,
        sem.salience ?? 0.5,
        isPrivateDerived(sem),
        sem.usage_count ?? 0,
        sem.last_used_at ?? null,
        derivedFrom(sem),
      );
      if (sem.state !== 'superseded') {
        insertVecSemantic.run(sem.id, ownerAgent, embeddingBuffer, sem.state);
      }
      insertFTSSemantic(db, sem.id, sem.content);
    }

    for (let i = 0; i < procedures.length; i++) {
      const proc = procedures[i]!;
      const ownerAgent = requireAgent(proc.agent, 'default');
      const embeddingBuffer = embeddingProvider.vectorToBuffer(procedureVectors[i]!);
      insertProcedure.run(
        proc.id,
        proc.content,
        ownerAgent,
        embeddingBuffer,
        proc.state,
        proc.trigger_conditions ?? null,
        jsonOrNull(proc.evidence_episode_ids || []),
        proc.success_count ?? 0,
        proc.failure_count ?? 0,
        embeddingProvider.modelName,
        embeddingProvider.modelVersion,
        proc.created_at,
        proc.last_reinforced_at ?? null,
        proc.retrieval_count ?? 0,
        proc.interference_count ?? 0,
        proc.salience ?? 0.5,
        isPrivateDerived(proc),
        proc.usage_count ?? 0,
        proc.last_used_at ?? null,
        derivedFrom(proc),
      );
      if (proc.state !== 'superseded') {
        insertVecProcedure.run(proc.id, ownerAgent, embeddingBuffer, proc.state);
      }
      insertFTSProcedure(db, proc.id, proc.content);
    }

    const insertAnchor = db.prepare(`INSERT INTO memory_anchors
      (id, memory_id, memory_type, agent, project_root, kind, value, state, created_at, last_verified_at, last_checked_at, broken_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const anchor of memoryAnchors) {
      const table = { episodic: 'episodes', semantic: 'semantics', procedural: 'procedures' }[
        anchor.memory_type
      ];
      const owner = db
        .prepare(`SELECT agent, content FROM ${table} WHERE id = ?`)
        .get(anchor.memory_id) as { agent: string; content: string } | undefined;
      if (
        !owner ||
        owner.agent !== anchor.agent ||
        !extractAnchorCandidates(owner.content).some(
          candidate => candidate.kind === anchor.kind && candidate.value === anchor.value,
        )
      ) {
        throw new Error('Grounding anchor does not match its memory and owner');
      }
      insertAnchor.run(
        anchor.id,
        anchor.memory_id,
        anchor.memory_type,
        owner.agent,
        anchor.project_root,
        anchor.kind,
        anchor.value,
        anchor.state,
        anchor.created_at,
        anchor.last_verified_at ?? null,
        anchor.last_checked_at ?? null,
        anchor.broken_at ?? null,
      );
    }

    // The log names memories that are gone, so nothing here can be checked
    // against a row. A record this store already holds wins over the snapshot.
    const insertDeletion = db.prepare(`INSERT OR IGNORE INTO memory_deletions
      (id, memory_id, memory_type, agent, kind, cause_id, events_cleared, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const deletion of memoryDeletions) {
      insertDeletion.run(
        deletion.id,
        deletion.memory_id,
        deletion.memory_type,
        deletion.agent,
        deletion.kind,
        deletion.cause_id ?? null,
        deletion.events_cleared,
        deletion.deleted_at,
      );
    }

    for (const link of causalLinks) {
      insertCausalLink.run(
        link.id,
        link.cause_id,
        link.effect_id,
        link.link_type ?? 'causal',
        link.mechanism ?? null,
        link.confidence ?? null,
        link.evidence_count ?? 1,
        link.created_at,
      );
    }

    for (const contradiction of contradictions) {
      insertContradiction.run(
        contradiction.id,
        contradiction.claim_a_id,
        contradiction.claim_a_type,
        contradiction.claim_b_id,
        contradiction.claim_b_type,
        contradiction.state,
        contradiction.resolution ?? null,
        contradiction.resolved_at ?? null,
        contradiction.reopened_at ?? null,
        contradiction.reopen_evidence_id ?? null,
        contradiction.created_at,
      );
    }

    for (const run of consolidationRuns) {
      insertConsolidationRun.run(
        run.id,
        run.checkpoint_cursor ?? null,
        jsonOrNull(run.input_episode_ids || []),
        jsonOrNull(run.output_memory_ids || []),
        jsonOrNull(run.confidence_deltas),
        run.consolidation_model ?? null,
        run.consolidation_prompt_hash ?? null,
        run.started_at ?? null,
        run.completed_at ?? null,
        run.status,
        jsonOrNull(run.rollback_data),
      );
    }

    for (const metric of consolidationMetrics) {
      insertConsolidationMetric.run(
        metric.id,
        metric.run_id,
        metric.min_cluster_size,
        metric.similarity_threshold,
        metric.episodes_evaluated,
        metric.clusters_found,
        metric.principles_extracted,
        metric.created_at,
      );
    }

    for (const event of memoryEvents) {
      insertMemoryEvent.run(
        event.id,
        event.session_id ?? null,
        event.event_type,
        event.source,
        event.actor_agent ?? null,
        event.tool_name ?? null,
        event.input_hash ?? null,
        event.output_hash ?? null,
        event.outcome ?? null,
        event.error_summary ?? null,
        event.cwd ?? null,
        event.file_fingerprints ?? null,
        event.redaction_state ?? 'unreviewed',
        event.action_key !== undefined ? event.action_key : actionKeyFromMetadata(event.metadata),
        event.hook_host !== undefined
          ? event.hook_host
          : indexedValueFromMetadata(event.metadata, 'autopilot_host'),
        event.hook_tool_use_id !== undefined
          ? event.hook_tool_use_id
          : indexedValueFromMetadata(event.metadata, 'autopilot_tool_use_id'),
        event.receipt_id !== undefined
          ? event.receipt_id
          : indexedValueFromMetadata(event.metadata, 'receipt_id'),
        event.metadata ?? null,
        event.created_at,
      );
    }
    restorePromotionLedger(db, snapshot.config ?? {});
  });

  writeImport.immediate();
}
