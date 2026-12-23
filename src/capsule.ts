import { createHash } from 'node:crypto';
import { entryBelongsToProject } from './project-memory.js';
/**
 * Memory Capsule — structured, evidence-backed retrieval packet.
 *
 * Replaces "loose list of relevant memories" with a ranked, categorized,
 * token-budgeted, explainable packet organized into nine sections:
 *   must_follow       — rules the agent must respect this turn
 *   project_facts     — stable facts about entities/concepts in the project
 *   user_preferences  — how this user works (told-by-user or tagged preference)
 *   procedures        — procedural memories the agent should apply
 *   risks             — recent failures + memories tagged risk/warning/failure
 *   recent_changes    — memories created or reinforced in the last N hours
 *   contradictions    — open contradictions in the memory store
 *   uncertain_or_disputed — low-confidence or disputed-state memories
 *   evidence          — IDs of every memory referenced in the other sections
 *
 * Every entry carries a `reason` explaining why it was included.
 */

import type Database from './sqlite.js';
import type { Audrey } from './audrey.js';
import type {
  EpisodeRow,
  RecallError,
  RecallResult,
  RecallOptions,
  MemoryType,
  MemoryState,
} from './types.js';
import { recentFailures, type FailurePattern } from './events.js';
import { groundingForMemories } from './grounding.js';
import { projectNamespace } from './project.js';
import { scoreEpisodicRow } from './recall-scoring.js';
import {
  commandFromFailureRecord,
  profileShellCommand,
  signaturesOverlap,
} from './shell-command.js';
import { requireAgent, resolveMemoryScope } from './utils.js';
import {
  controlTrustFor,
  isAutopilotFailureEpisode,
  STATED_IN_CONTEXT_KEY,
  TRUST_CONTEXT_KEY,
  type ControlTrust,
} from './trust.js';

export { isAutopilotFailureEpisode };

export type CapsuleMode = 'balanced' | 'conservative' | 'aggressive';

export interface CapsuleOptions {
  limit?: number;
  budgetChars?: number;
  mode?: CapsuleMode;
  scope?: RecallOptions['scope'];
  agent?: string;
  recentChangeWindowHours?: number;
  /** Recorded tool failures, from the event log and from Autopilot's failure memories. */
  includeRisks?: boolean;
  includeContradictions?: boolean;
  /** How far back to look for tool-failure risks. Defaults to 168 (7 days). */
  recentFailureWindowHours?: number;
  /** Max tool-failure patterns to surface in the risks section. Defaults to 5. */
  failureLimit?: number;
  recall?: RecallOptions;
  /** Scope tool-failure risks to the project containing this directory. */
  cwd?: string;
  /**
   * Memory ids already surfaced earlier in the session. Excluded entries are
   * dropped before budget truncation and never consume budget; the recall
   * candidate pool widens to compensate so exclusion surfaces genuinely new
   * memories instead of just shrinking the capsule.
   */
  excludeIds?: Iterable<string>;
  /** Previously rendered versions; changed state/content remains eligible. */
  excludeEntryKeys?: Iterable<string>;
  projectNamespace?: string;
  /**
   * Verb signatures of the shell command this capsule is a preflight for.
   * When set, an Autopilot-recorded Bash failure is surfaced only if it ran
   * one of the same signatures; a prompt capsule leaves it unset and lets
   * semantic similarity decide.
   */
  actionSignatures?: string[];
  /**
   * Sections that claim the budget before the rest, in this order. Everything
   * else competes on relevance, so a caller that acts on particular sections
   * lists them here to keep them from being crowded out. Defaults to
   * must_follow.
   */
  prioritySections?: readonly (keyof MemoryCapsule['sections'])[];
  /**
   * The most characters of one entry the caller will show. Longer entries are
   * charged this much against the budget instead of their full length; their
   * content is still returned whole. Unset charges the full length.
   */
  maxEntryChars?: number;
  /**
   * Leave out entries less relevant than this (see CapsuleEntry.relevance).
   * They never consume budget, and `truncated` does not count them.
   */
  minRelevance?: number;
  /**
   * List each memory once, in the first of its sections in ONE_SECTION_ORDER.
   * Unset lists it in every section it belongs to.
   */
  oncePerMemory?: boolean;
}

// Ceiling on how far excludeIds can widen the recall candidate pool, so a
// long session with many previously-seen ids cannot make a single capsule
// call recall an unbounded number of candidates.
const MAX_CAPSULE_RECALL_LIMIT = 200;

export type CapsuleEntryType =
  'episode' | 'semantic' | 'procedural' | 'tool_failure' | 'contradiction';

export interface CapsuleEntry {
  memory_id: string;
  memory_type: CapsuleEntryType;
  content: string;
  confidence: number;
  /**
   * How closely the entry matches the query, from 0 to 1 (see
   * RecallResult.relevance). A contradiction takes the relevance of its
   * closer claim. Recent tool failures are listed whatever the query says, so
   * theirs is 0, as is every entry's when the query is blank.
   */
  relevance: number;
  scope?: string;
  evidence?: string[];
  reason: string;
  source?: string;
  tags?: string[];
  state?: MemoryState;
  created_at?: string;
  recommended_action?: string;
  /** Provenance trust for control-memory escalation — see src/trust.ts. */
  trust: ControlTrust;
  /**
   * Set to 'broken' when a checkable claim this memory makes about the
   * project has stopped holding — see src/grounding.ts. Absent means the
   * memory carries no checkable claims, which is not a clean bill of health.
   */
  grounding?: 'grounded' | 'broken';
  /** Present only on tool_failure entries; the pattern the entry summarizes. */
  failure_pattern?: FailurePattern;
  /** Set when consolidation wrote this memory from recorded tool failures alone. */
  derived_from?: 'tool-failure';
}

export function capsuleEntryKey(entry: CapsuleEntry): string {
  const version = JSON.stringify([
    entry.content,
    entry.state,
    entry.grounding,
    entry.trust,
    entry.reason,
    entry.recommended_action,
  ]);
  return `${entry.memory_id}@${createHash('sha256').update(version).digest('hex')}`;
}

export interface MemoryCapsule {
  query: string;
  generated_at: string;
  budget_chars: number;
  used_chars: number;
  truncated: boolean;
  policy: {
    mode: CapsuleMode;
    recent_change_window_hours: number;
  };
  sections: {
    must_follow: CapsuleEntry[];
    project_facts: CapsuleEntry[];
    user_preferences: CapsuleEntry[];
    procedures: CapsuleEntry[];
    risks: CapsuleEntry[];
    recent_changes: CapsuleEntry[];
    contradictions: CapsuleEntry[];
    uncertain_or_disputed: CapsuleEntry[];
  };
  evidence_ids: string[];
  recall_errors?: RecallError[];
}

const MUST_FOLLOW_TAGS = new Set(['must-follow', 'must', 'required', 'never', 'always', 'policy']);
const PREFERENCE_TAGS = new Set(['preference', 'prefers', 'user-preference']);
const RISK_TAGS = new Set([
  'risk',
  'warning',
  'failure',
  'tool-failure',
  'failure-prevention',
  'danger',
]);
const PROCEDURE_TAGS = new Set(['procedure', 'playbook', 'howto', 'workflow']);

// The order sections are considered in when nothing else separates two entries.
const SECTION_PRIORITY: readonly (keyof MemoryCapsule['sections'])[] = [
  'must_follow',
  'risks',
  'contradictions',
  'procedures',
  'project_facts',
  'user_preferences',
  'recent_changes',
  'uncertain_or_disputed',
];

// Where a memory goes when it may be listed only once. Doubt comes before
// everything but a rule, so a disputed memory never loses its warning label.
const ONE_SECTION_ORDER: readonly (keyof MemoryCapsule['sections'])[] = [
  'must_follow',
  'uncertain_or_disputed',
  'risks',
  'procedures',
  'user_preferences',
  'project_facts',
  'recent_changes',
];

const DEFAULT_PRIORITY_SECTIONS: readonly (keyof MemoryCapsule['sections'])[] = ['must_follow'];

const MUST_FOLLOW_REASON = 'Tagged as a must-follow rule.';
const UNCONFIRMED_REASON = 'Stated as a rule; the user has not confirmed it.';
const USER_STATED_REASON = 'User-stated preference.';

interface EpisodeTagRow {
  id: string;
  tags: string | null;
  source: string;
  created_at: string;
  private: number;
  agent?: string | null;
  context: string | null;
}

interface SemanticTagRow {
  id: string;
  state: string;
  evidence_episode_ids: string | null;
  created_at: string;
  last_reinforced_at: string | null;
}

interface ContradictionRow {
  id: string;
  claim_a_id: string;
  claim_b_id: string;
  claim_a_type: string;
  claim_b_type: string;
  state: string;
  created_at: string;
}

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // fall through: some rows may have been stored as comma-separated
  }
  return String(raw)
    .split(',')
    .map(t => t.trim())
    .filter(Boolean);
}

function parseEvidence(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // ignore
  }
  return [];
}

function memoryTypeOf(t: MemoryType): CapsuleEntryType {
  if (t === 'episodic') return 'episode';
  if (t === 'procedural') return 'procedural';
  return 'semantic';
}

function withinWindow(createdAt: string | undefined, windowMs: number): boolean {
  if (!createdAt) return false;
  const t = Date.parse(createdAt);
  if (!Number.isFinite(t)) return false;
  return Date.now() - t <= windowMs;
}

function hashMatchesAny(tags: string[], pool: Set<string>): boolean {
  for (const tag of tags) {
    if (pool.has(tag.toLowerCase())) return true;
  }
  return false;
}

function buildRecallEntry(
  result: RecallResult,
  enrichment: { tags: string[]; evidence: string[]; scope?: string },
  reason: string,
  trust: ControlTrust,
): CapsuleEntry {
  return {
    memory_id: result.id,
    memory_type: memoryTypeOf(result.type),
    content: result.content,
    confidence: result.confidence,
    relevance: result.relevance,
    scope: enrichment.scope,
    evidence: enrichment.evidence.length > 0 ? enrichment.evidence : undefined,
    // A memory that no longer describes the project is worth reading with
    // that fact attached, so the note joins the reason the entry is here
    // rather than sitting in a field a renderer might drop.
    reason: result.groundingNote ? `${reason} ${result.groundingNote}` : reason,
    source: result.source,
    tags: enrichment.tags.length > 0 ? enrichment.tags : undefined,
    state: result.state,
    created_at: result.createdAt,
    trust,
    grounding: result.grounding,
    ...(result.derivedFrom ? { derived_from: result.derivedFrom } : {}),
  };
}

function shortenError(value: string, max = 240): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

// Whoever records an event chooses the tool name in it, and it is printed in
// Audrey's own sentences. Kept to the characters and length of a name, it
// cannot become a sentence there.
function safeToolName(name: string): string {
  return name.replace(/[^\w.:@/-]+/g, '_').slice(0, 100);
}

function buildFailureEntry(f: FailurePattern): CapsuleEntry {
  const toolLabel = f.tool_name ? safeToolName(f.tool_name) : 'unknown tool';
  const idLabel = f.tool_name ? toolLabel : 'unknown';
  // The full error lives in the memory_events row; the capsule only needs
  // enough to recognize the failure, not the whole stack trace.
  const summary = f.last_error_summary
    ? `${toolLabel} failed ${f.failure_count}x recently — last error: ${shortenError(f.last_error_summary)}`
    : `${toolLabel} failed ${f.failure_count}x recently`;
  return {
    memory_id: `failure:${idLabel}:${f.last_failed_at}`,
    memory_type: 'tool_failure',
    content: summary,
    confidence: Math.min(0.5 + (f.failure_count - 1) * 0.1, 0.95),
    relevance: 0,
    reason: `Tool ${toolLabel} failed recently; treat as preflight warning.`,
    created_at: f.last_failed_at,
    recommended_action: `Before re-running ${toolLabel}, check preflight conditions from the last failure.`,
    // Synthetic — not derived from a claimed source, so never must-follow eligible.
    trust: 'untrusted',
    failure_pattern: f,
  };
}

function buildContradictionEntry(
  row: ContradictionRow,
  reason: string,
  relevance: number,
): CapsuleEntry {
  return {
    memory_id: row.id,
    memory_type: 'contradiction',
    content: `Contradiction between ${row.claim_a_type}:${row.claim_a_id} and ${row.claim_b_type}:${row.claim_b_id}`,
    confidence: 0.5,
    relevance,
    reason,
    created_at: row.created_at,
    state: 'disputed',
    evidence: [row.claim_a_id, row.claim_b_id],
    recommended_action: 'Resolve or mark context_dependent before acting on either claim.',
    // Synthetic — not derived from a claimed source, so never must-follow eligible.
    trust: 'untrusted',
  };
}

function parseContextRecord(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

// Newer failure episodes carry their signatures in context; older rows only
// have the command text inside the failure sentence, so it is parsed back out.
function failureEpisodeSignatures(
  rawContext: string | null,
  content: string,
): string[] | undefined {
  const context = parseContextRecord(rawContext);
  const stored = context?.['commandSignatures'];
  if (typeof stored === 'string') {
    try {
      const parsed: unknown = JSON.parse(stored);
      if (Array.isArray(parsed)) {
        return parsed.filter((value): value is string => typeof value === 'string');
      }
    } catch {
      // Fall through to the command text.
    }
  }
  const command = commandFromFailureRecord(content);
  return command === undefined ? undefined : profileShellCommand(command).signatures;
}

function failureEpisodeMatchesAction(
  rawContext: string | null,
  content: string,
  actionSignatures: string[] | undefined,
): boolean {
  if (!actionSignatures) return true;
  const signatures = failureEpisodeSignatures(rawContext, content);
  // Not a shell failure (an Edit, a Write, an MCP tool): preflight's
  // tool-name gate is the relevant comparison.
  if (signatures === undefined) return true;
  return signaturesOverlap(signatures, actionSignatures);
}

function loadEpisodeEnrichment(db: Database, id: string): EpisodeTagRow | undefined {
  return db
    .prepare(
      `SELECT id, tags, source, created_at, private, agent, context FROM episodes WHERE id = ?`,
    )
    .get(id) as EpisodeTagRow | undefined;
}

function episodeProjectNamespace(row: EpisodeTagRow | undefined): string | undefined {
  if (!row?.context) return undefined;
  try {
    const parsed: unknown = JSON.parse(row.context);
    const namespace =
      parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)['projectNamespace']
        : undefined;
    return typeof namespace === 'string' && namespace ? namespace : undefined;
  } catch {
    return undefined;
  }
}

function loadSemanticEnrichment(db: Database, id: string): SemanticTagRow | undefined {
  return db
    .prepare(
      `SELECT id, state, evidence_episode_ids, created_at, last_reinforced_at FROM semantics WHERE id = ?`,
    )
    .get(id) as SemanticTagRow | undefined;
}

function loadProcedureEnrichment(db: Database, id: string): SemanticTagRow | undefined {
  return db
    .prepare(
      `SELECT id, state, evidence_episode_ids, created_at, last_reinforced_at FROM procedures WHERE id = ?`,
    )
    .get(id) as SemanticTagRow | undefined;
}

function loadOpenContradictions(db: Database, limit: number, agent?: string): ContradictionRow[] {
  return db
    .prepare(
      `
    WITH claim_agents AS (
      SELECT id, 'episodic' AS memory_type, agent FROM episodes
      UNION ALL
      SELECT id, 'semantic' AS memory_type, agent FROM semantics
      UNION ALL
      SELECT id, 'procedural' AS memory_type, agent FROM procedures
    )
    SELECT c.id, c.claim_a_id, c.claim_b_id, c.claim_a_type, c.claim_b_type, c.state, c.created_at
    FROM contradictions c
    JOIN claim_agents a ON a.id = c.claim_a_id AND a.memory_type = c.claim_a_type
    JOIN claim_agents b ON b.id = c.claim_b_id AND b.memory_type = c.claim_b_type
    WHERE c.state = 'open'
      AND a.agent = b.agent
      ${agent ? 'AND a.agent = ?' : ''}
    ORDER BY c.created_at DESC
    LIMIT ?
  `,
    )
    .all(...(agent ? [agent, limit] : [limit])) as ContradictionRow[];
}

function categorize(
  entry: CapsuleEntry,
  result: RecallResult,
  tags: string[],
  recentWindowMs: number,
  controlTrust: ControlTrust,
): Array<keyof MemoryCapsule['sections']> {
  const sections = new Set<keyof MemoryCapsule['sections']>();
  const lowerTags = tags.map(t => t.toLowerCase());
  // 'legacy' still escalates (existing must-follow memories predating trust
  // tracking must keep working) but stays advisory via entry.trust; only a
  // forged or unverified claim on a post-cutoff memory is excluded outright.
  //
  // Broken grounding also blocks escalation. A must-follow rule that names a
  // file or script which no longer exists is the worst thing to hand Guard:
  // must_follow and risks are the two sections that can turn into a
  // high-severity block, and the rule cannot be followed. Such a memory is
  // surfaced as uncertain instead of enforced, and is still readable by anyone
  // who wants to repair it.
  //
  // Tag-derived risks get the same gate. Without it, any client able to
  // encode could plant one untrusted 'risk'-tagged memory and have Guard
  // hard-block every action it is recalled for. Tool-failure risks are
  // unaffected: they come from memory_events, and Autopilot's own failure
  // episodes are routed before this function is reached.
  const groundingBroken = result.grounding === 'broken';
  const eligibleForControl = controlTrust !== 'untrusted' && !groundingBroken;

  if (eligibleForControl && hashMatchesAny(lowerTags, MUST_FOLLOW_TAGS)) {
    sections.add('must_follow');
  } else if (!eligibleForControl && hashMatchesAny(lowerTags, MUST_FOLLOW_TAGS)) {
    sections.add('uncertain_or_disputed');
  }

  if (eligibleForControl && hashMatchesAny(lowerTags, RISK_TAGS)) {
    sections.add('risks');
  } else if (!eligibleForControl && hashMatchesAny(lowerTags, RISK_TAGS)) {
    sections.add('uncertain_or_disputed');
  }

  if (entry.memory_type === 'procedural' || hashMatchesAny(lowerTags, PROCEDURE_TAGS)) {
    sections.add('procedures');
  }

  if (hashMatchesAny(lowerTags, PREFERENCE_TAGS) || result.source === 'told-by-user') {
    sections.add('user_preferences');
  }

  if (
    entry.state === 'disputed' ||
    entry.state === 'context_dependent' ||
    groundingBroken ||
    result.confidence < 0.55
  ) {
    sections.add('uncertain_or_disputed');
  }

  if (withinWindow(result.createdAt, recentWindowMs)) {
    sections.add('recent_changes');
  }

  if (sections.size === 0) {
    if (entry.memory_type === 'semantic') {
      sections.add('project_facts');
    } else if (entry.memory_type === 'episode') {
      sections.add('project_facts');
    }
  }

  return [...sections];
}

function charsOf(entry: CapsuleEntry, maxEntryChars = Infinity): number {
  return Math.min(entry.content.length, maxEntryChars) + (entry.recommended_action?.length ?? 0);
}

export async function buildCapsule(
  audrey: Audrey,
  query: string,
  options: CapsuleOptions = {},
): Promise<MemoryCapsule> {
  const mode: CapsuleMode =
    options.mode ?? (process.env['AUDREY_CAPSULE_MODE'] as CapsuleMode | undefined) ?? 'balanced';
  const budgetChars =
    options.budgetChars ??
    Number.parseInt(process.env['AUDREY_CONTEXT_BUDGET_CHARS'] ?? '4000', 10);
  const recentChangeWindowHours = options.recentChangeWindowHours ?? 24;
  const excludeIds = options.excludeIds ? new Set(options.excludeIds) : undefined;
  const excludeEntryKeys = new Set(options.excludeEntryKeys);
  const excludedCount = (excludeIds?.size ?? 0) + excludeEntryKeys.size;
  const baseRecallLimit =
    options.limit ?? (mode === 'conservative' ? 8 : mode === 'aggressive' ? 24 : 16);
  // Widen the candidate pool by however many ids are being excluded so
  // filtering them out still leaves room for genuinely new memories, instead
  // of just returning a shorter capsule built from the same fixed top slots.
  const recallLimit = excludedCount
    ? Math.min(baseRecallLimit + excludedCount, MAX_CAPSULE_RECALL_LIMIT)
    : baseRecallLimit;
  const recentWindowMs = recentChangeWindowHours * 60 * 60 * 1000;
  const includeRisks = options.includeRisks ?? true;
  const includeContradictions = options.includeContradictions ?? true;
  const memoryScope = resolveMemoryScope(options.scope ?? options.recall?.scope, 'agent');
  const memoryAgent = requireAgent(options.agent ?? options.recall?.agent, audrey.agent);

  const sections: MemoryCapsule['sections'] = {
    must_follow: [],
    project_facts: [],
    user_preferences: [],
    procedures: [],
    risks: [],
    recent_changes: [],
    contradictions: [],
    uncertain_or_disputed: [],
  };

  const evidenceIds = new Set<string>();
  const seenPerSection = new Map<keyof MemoryCapsule['sections'], Set<string>>();

  function push(section: keyof MemoryCapsule['sections'], entry: CapsuleEntry): void {
    if (excludeIds?.has(entry.memory_id) || excludeEntryKeys.has(capsuleEntryKey(entry))) return;
    if (entry.relevance < (options.minRelevance ?? 0)) return;
    if (
      options.projectNamespace &&
      !entryBelongsToProject(audrey, entry, options.projectNamespace, memoryAgent)
    )
      return;
    let seen = seenPerSection.get(section);
    if (!seen) {
      seen = new Set();
      seenPerSection.set(section, seen);
    }
    if (seen.has(entry.memory_id)) return;
    seen.add(entry.memory_id);
    sections[section].push(entry);
    evidenceIds.add(entry.memory_id);
    for (const id of entry.evidence ?? []) evidenceIds.add(id);
  }

  const results = await audrey.recall(query, {
    ...(options.recall ?? {}),
    limit: recallLimit,
    scope: memoryScope,
    agent: memoryAgent,
  });
  const recallErrors = results.errors ?? [];

  // The order recall settled on, which also reflects context and grounding.
  const recallRank = new Map(results.map((result, index) => [result.id, index]));
  const relevanceById = new Map(results.map(result => [result.id, result.relevance]));

  const db = audrey.db;

  const cwdNamespace = options.cwd ? projectNamespace(options.cwd) : undefined;

  for (const result of results) {
    if (excludeIds?.has(result.id)) continue;
    let tags: string[] = [];
    let evidence: string[] = [];
    let scope: string | undefined;
    let rawContext: string | null = null;

    if (result.type === 'episodic') {
      const row = loadEpisodeEnrichment(db, result.id);
      tags = parseTags(row?.tags);
      scope = row?.agent ? `agent:${row.agent}` : undefined;
      rawContext = row?.context ?? null;
      // Tool-failure episodes are project-local operational records (their
      // durable lessons travel via consolidation instead). A failure recorded
      // in another project is noise here, even under shared scope.
      if (cwdNamespace && tags.some(tag => tag.toLowerCase() === 'tool-failure')) {
        const episodeNamespace = episodeProjectNamespace(row);
        if (episodeNamespace && episodeNamespace !== cwdNamespace) continue;
      }
    } else if (result.type === 'semantic') {
      const row = loadSemanticEnrichment(db, result.id);
      evidence = parseEvidence(row?.evidence_episode_ids);
    } else if (result.type === 'procedural') {
      const row = loadProcedureEnrichment(db, result.id);
      evidence = parseEvidence(row?.evidence_episode_ids);
    }

    const controlTrust = controlTrustFor({
      source: result.source,
      context: rawContext,
      createdAt: result.createdAt,
    });

    const entry = buildRecallEntry(
      result,
      { tags, evidence, scope },
      'Matched query via semantic similarity.',
      controlTrust,
    );
    // Autopilot's own failure records are operational evidence, not claims
    // about the project: never a project fact, and once decayed they are
    // stale rather than "uncertain". Under a preflight they count only when
    // they ran what the proposed action runs; a prompt query has no action
    // to compare against, so similarity alone decides there.
    if (result.type === 'episodic' && isAutopilotFailureEpisode(result.source, tags)) {
      if (!includeRisks) continue;
      if (!failureEpisodeMatchesAction(rawContext, result.content, options.actionSignatures)) {
        continue;
      }
      push('risks', {
        ...entry,
        reason: options.actionSignatures
          ? 'Autopilot recorded a failure of the same command.'
          : 'Autopilot recorded a related tool failure.',
      });
      continue;
    }
    // Consolidation rewords failure records but adds no source of its own, so
    // the result is never a project fact, a procedure or news. It stays
    // readable in the one section that says to verify it first.
    if (result.derivedFrom === 'tool-failure') {
      push('uncertain_or_disputed', {
        ...entry,
        reason: 'Derived from recorded tool failures only; nobody stated it.',
      });
      continue;
    }
    const assigned = categorize(entry, result, tags, recentWindowMs, controlTrust);
    const listed = options.oncePerMemory
      ? ONE_SECTION_ORDER.filter(section => assigned.includes(section)).slice(0, 1)
      : assigned;
    for (const section of listed) {
      const entryForSection = { ...entry };
      if (section === 'recent_changes') {
        entryForSection.reason = 'Created or reinforced inside the recent-change window.';
      } else if (section === 'must_follow') {
        entryForSection.reason = MUST_FOLLOW_REASON;
      } else if (section === 'procedures') {
        entryForSection.reason =
          entry.memory_type === 'procedural'
            ? 'Procedural memory matching query.'
            : 'Tagged as a procedure.';
      } else if (section === 'user_preferences') {
        entryForSection.reason =
          result.source === 'told-by-user' ? USER_STATED_REASON : 'Tagged as a user preference.';
      } else if (section === 'risks') {
        entryForSection.reason = 'Tagged as a risk or warning.';
      } else if (section === 'uncertain_or_disputed') {
        entryForSection.reason =
          entry.state === 'disputed' ? 'Disputed memory.' : 'Low-confidence memory.';
      }
      push(section, entryForSection);
    }
  }

  // 2. Tool-failure risks from memory_events
  if (includeRisks) {
    const recentFailureWindowHours = options.recentFailureWindowHours ?? 168;
    const failures = recentFailures(db, {
      since: new Date(Date.now() - recentFailureWindowHours * 60 * 60 * 1000).toISOString(),
      limit: options.failureLimit ?? 5,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(memoryScope === 'agent' ? { actorAgent: memoryAgent } : {}),
    });
    for (const failure of failures) {
      push('risks', buildFailureEntry(failure));
    }
  }

  // 3. Open contradictions
  if (includeContradictions) {
    const contradictions = loadOpenContradictions(
      db,
      5,
      memoryScope === 'agent' ? memoryAgent : undefined,
    );
    for (const row of contradictions) {
      push(
        'contradictions',
        buildContradictionEntry(
          row,
          'Open contradiction — both sides referenced in capsule.',
          Math.max(relevanceById.get(row.claim_a_id) ?? 0, relevanceById.get(row.claim_b_id) ?? 0),
        ),
      );
    }
  }

  // 4. Enforce the token budget, most relevant entries first.
  let usedChars = 0;
  let truncated = false;
  const prunedSections: MemoryCapsule['sections'] = {
    must_follow: [],
    project_facts: [],
    user_preferences: [],
    procedures: [],
    risks: [],
    recent_changes: [],
    contradictions: [],
    uncertain_or_disputed: [],
  };

  // An entry that wasn't recalled itself ranks with the closest memory it
  // refers to, or last if it refers to none.
  const rankOf = (entry: CapsuleEntry): number =>
    recallRank.get(entry.memory_id) ??
    Math.min(...(entry.evidence ?? []).map(id => recallRank.get(id) ?? Infinity));
  const byRelevance = (a: CapsuleEntry, b: CapsuleEntry): number => {
    const [rankA, rankB] = [rankOf(a), rankOf(b)];
    return rankA === rankB ? b.confidence - a.confidence : rankA - rankB;
  };
  const place = (section: keyof MemoryCapsule['sections'], entry: CapsuleEntry): void => {
    const cost = charsOf(entry, options.maxEntryChars);
    if (usedChars + cost > budgetChars) {
      truncated = true;
      return;
    }
    prunedSections[section].push(entry);
    usedChars += cost;
  };

  const prioritySections = options.prioritySections ?? DEFAULT_PRIORITY_SECTIONS;
  for (const section of prioritySections) {
    for (const entry of [...sections[section]].sort(byRelevance)) place(section, entry);
  }
  const remaining = SECTION_PRIORITY.filter(section => !prioritySections.includes(section))
    .flatMap(section => sections[section].map(entry => ({ section, entry })))
    .sort((a, b) => byRelevance(a.entry, b.entry));
  for (const { section, entry } of remaining) place(section, entry);

  return {
    query,
    generated_at: new Date().toISOString(),
    budget_chars: budgetChars,
    used_chars: usedChars,
    truncated,
    policy: {
      mode,
      recent_change_window_hours: recentChangeWindowHours,
    },
    sections: prunedSections,
    evidence_ids: [...evidenceIds],
    ...(recallErrors.length > 0 ? { recall_errors: recallErrors } : {}),
  };
}

// Autopilot tags what it captures from a prompt with the kind of statement it
// was. Rules typed before rules carried must-follow have only durable-intent.
const STATED_RULE_TAGS = new Set(['must-follow', 'durable-intent']);

export interface UserRulesOptions {
  projectNamespace: string;
  /** Characters of memory text to include at most. */
  budgetChars: number;
  scope?: RecallOptions['scope'];
  maxEntryChars?: number;
}

/**
 * The rules and preferences the user stated in their own words, for one
 * project and for every project. A session start has no question to rank
 * memories against, so these are read by who said them, newest first, and
 * nothing is recalled: no embedding model has to load. A rule that waits for
 * the user to confirm it comes last, as something uncertain.
 */
export function buildUserRulesCapsule(audrey: Audrey, options: UserRulesOptions): MemoryCapsule {
  const shared = resolveMemoryScope(options.scope, 'agent') === 'shared';
  const rows = audrey.db
    .prepare(
      `SELECT * FROM episodes
       WHERE superseded_by IS NULL AND "private" = 0
         AND ((source = 'told-by-user' AND context LIKE '%"${TRUST_CONTEXT_KEY}"%')
           OR (tags LIKE '%"must-follow"%' AND context LIKE '%"${STATED_IN_CONTEXT_KEY}"%'))
         ${shared ? '' : 'AND agent = ?'}
       ORDER BY created_at DESC, id DESC`,
    )
    .all(...(shared ? [] : [audrey.agent])) as EpisodeRow[];
  const grounding = groundingForMemories(
    audrey.db,
    rows.map(row => row.id),
  );

  const capsule: MemoryCapsule = {
    query: '',
    generated_at: new Date().toISOString(),
    budget_chars: options.budgetChars,
    used_chars: 0,
    truncated: false,
    policy: { mode: 'conservative', recent_change_window_hours: 0 },
    sections: {
      must_follow: [],
      project_facts: [],
      user_preferences: [],
      procedures: [],
      risks: [],
      recent_changes: [],
      contradictions: [],
      uncertain_or_disputed: [],
    },
    evidence_ids: [],
  };

  const stated = rows.flatMap(row => {
    const tags = parseTags(row.tags);
    const lowerTags = tags.map(tag => tag.toLowerCase());
    const isRule = hashMatchesAny(lowerTags, STATED_RULE_TAGS);
    if (!isRule && !hashMatchesAny(lowerTags, PREFERENCE_TAGS)) return [];
    const trust = controlTrustFor({
      source: row.source,
      context: row.context,
      createdAt: row.created_at,
    });
    const state = grounding.get(row.id)?.state;
    if (state === 'broken') return [];
    const mustFollow = hashMatchesAny(lowerTags, MUST_FOLLOW_TAGS);
    const waits = trust !== 'verified';
    const asksToBeConfirmed = row.context?.includes(`"${STATED_IN_CONTEXT_KEY}"`);
    if (waits && !(mustFollow && asksToBeConfirmed)) return [];
    const entry = buildRecallEntry(
      { ...scoreEpisodicRow(row, 0), ...(state ? { grounding: state } : {}) },
      { tags, evidence: [], scope: row.agent ? `agent:${row.agent}` : undefined },
      waits ? UNCONFIRMED_REASON : mustFollow ? MUST_FOLLOW_REASON : USER_STATED_REASON,
      trust,
    );
    const section = waits
      ? 'uncertain_or_disputed'
      : mustFollow
        ? 'must_follow'
        : 'user_preferences';
    const rank = waits ? 2 : isRule ? 0 : 1;
    return entryBelongsToProject(audrey, entry, options.projectNamespace, row.agent)
      ? [{ entry, section, rank } as const]
      : [];
  });

  // Rules first: a preference left out costs less than a rule left out.
  for (const { entry, section } of stated.sort((a, b) => a.rank - b.rank)) {
    const cost = charsOf(entry, options.maxEntryChars);
    if (capsule.used_chars + cost > options.budgetChars) {
      capsule.truncated = true;
      continue;
    }
    capsule.sections[section].push(entry);
    capsule.evidence_ids.push(entry.memory_id);
    capsule.used_chars += cost;
  }
  return capsule;
}
