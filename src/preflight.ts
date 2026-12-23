import { memoryIdBelongsToProject } from './project-memory.js';
import type { Audrey } from './audrey.js';
import { guardActionKey } from './action-key.js';
import {
  isAutopilotFailureEpisode,
  type CapsuleEntry,
  type CapsuleMode,
  type MemoryCapsule,
} from './capsule.js';
import type { FailurePattern } from './events.js';
import { redact } from './redact.js';
import { controlTrustFor, type ControlTrust } from './trust.js';
import type { MemoryStatusResult, RecallOptions, RecallResult } from './types.js';
import { requireAgent, resolveMemoryScope } from './utils.js';

export type PreflightDecision = 'go' | 'caution' | 'block';
export type PreflightSeverity = 'info' | 'low' | 'medium' | 'high';
export type PreflightWarningType =
  | 'recent_failure'
  | 'must_follow'
  | 'risk'
  | 'procedure'
  | 'contradiction'
  | 'uncertain'
  | 'memory_health';

export interface PreflightOptions {
  /** Restrict all memory evidence before evaluating Guard. */
  projectNamespace?: string;
  tool?: string;
  actionDigest?: string;
  sessionId?: string;
  cwd?: string;
  files?: string[];
  strict?: boolean;
  limit?: number;
  budgetChars?: number;
  mode?: CapsuleMode;
  recentFailureWindowHours?: number;
  recentChangeWindowHours?: number;
  includeCapsule?: boolean;
  includeStatus?: boolean;
  recordEvent?: boolean;
  scope?: RecallOptions['scope'];
  agent?: string;
  /** Verb signatures of the proposed shell command; see AgentAction.signatures. */
  actionSignatures?: string[];
}

export interface PreflightWarning {
  type: PreflightWarningType;
  severity: PreflightSeverity;
  message: string;
  reason: string;
  evidence_id?: string;
  recommended_action?: string;
}

export interface MemoryPreflight {
  action: string;
  query: string;
  tool?: string;
  cwd?: string;
  generated_at: string;
  decision: PreflightDecision;
  verdict: 'clear' | 'caution' | 'blocked';
  ok_to_proceed: boolean;
  risk_score: number;
  summary: string;
  warnings: PreflightWarning[];
  recent_failures: FailurePattern[];
  status?: MemoryStatusResult;
  recommended_actions: string[];
  evidence_ids: string[];
  preflight_event_id?: string;
  capsule?: MemoryCapsule;
}

const SEVERITY_SCORE: Record<PreflightSeverity, number> = {
  info: 0.1,
  low: 0.25,
  medium: 0.55,
  high: 0.85,
};

function isNonEmptyText(value: string): boolean {
  return value.trim().length > 0;
}

function shorten(value: string, max = 320): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}...`;
}

function matchesToolOrAction(
  action: string,
  requestedTool: string | undefined,
  failedTool: string | null | undefined,
): boolean {
  if (!failedTool) return false;
  const failed = failedTool.toLowerCase();
  const tool = requestedTool?.toLowerCase();
  const actionText = action.toLowerCase();

  return Boolean(
    (tool && (failed === tool || failed.includes(tool) || tool.includes(failed))) ||
    actionText.includes(failed),
  );
}

function trustNote(trust: ControlTrust): string {
  return trust === 'verified'
    ? 'Trust level: verified control memory.'
    : 'Trust level: legacy control memory (recorded before trust tracking existed) — severity capped, cannot force a block on its own.';
}

function warningFromEntry(
  type: PreflightWarningType,
  severity: PreflightSeverity,
  entry: CapsuleEntry,
  fallbackAction: string,
  trust?: ControlTrust,
): PreflightWarning {
  return {
    type,
    severity,
    message: shorten(entry.content),
    reason: trust ? `${entry.reason} ${trustNote(trust)}` : entry.reason,
    evidence_id: entry.memory_id,
    recommended_action: entry.recommended_action ?? fallbackAction,
  };
}

function toolFromFailureEntry(entry: CapsuleEntry): string | undefined {
  const fromId = entry.memory_id.match(/^failure:([^:]+):/)?.[1];
  if (fromId) return fromId;
  return (
    entry.content.match(/^Tool failure: ([^\s]+) failed\b/)?.[1] ??
    entry.content.match(/^([^\s]+) failed\b/)?.[1]
  );
}

function isToolFailureEntry(entry: CapsuleEntry): boolean {
  if (entry.memory_type === 'tool_failure') return true;
  // Only Autopilot-learned failure episodes (tool-result source) get the
  // tool-matched medium-severity treatment. A user-authored memory that
  // happens to carry the tag stays a full high-severity risk.
  return isAutopilotFailureEpisode(entry.source, entry.tags ?? []);
}

function addWarning(
  warnings: PreflightWarning[],
  seen: Set<string>,
  warning: PreflightWarning,
): void {
  const key = `${warning.type}:${warning.evidence_id ?? warning.message}`;
  if (seen.has(key)) return;
  seen.add(key);
  warnings.push(warning);
}

function warningFromTaggedRecall(
  result: RecallResult,
  trust: ControlTrust,
  fallbackAction: string,
): PreflightWarning {
  return {
    type: 'must_follow',
    severity: trust === 'verified' ? 'high' : 'medium',
    message: shorten(result.content),
    reason: `Matched a must-follow memory through the tagged control-memory sweep. ${trustNote(trust)}`,
    evidence_id: result.id,
    recommended_action: fallbackAction,
  };
}

function loadEpisodeContext(audrey: Audrey, id: string): string | null {
  const row = audrey.db.prepare('SELECT context FROM episodes WHERE id = ?').get(id) as
    { context: string | null } | undefined;
  return row?.context ?? null;
}

// Raw recall rows carry no context column (only episodes do), so an explicit
// user-verified override recorded there is only visible for episodic matches.
// Falling back to source+createdAt alone still fails closed: it can only
// under-trust a legitimately verified memory, never fabricate trust.
function controlTrustForResult(audrey: Audrey, result: RecallResult): ControlTrust {
  const context = result.type === 'episodic' ? loadEpisodeContext(audrey, result.id) : null;
  return controlTrustFor({ source: result.source, context, createdAt: result.createdAt });
}

// A cheap existence probe so the expensive tagged-recall sweep (embedding +
// KNN + confidence scoring) only runs when it could possibly find something.
// A false positive here just means the full sweep runs and finds nothing —
// safe. A false negative would silently hide a real must-follow memory, so
// this deliberately over-matches (unscoped, substring) rather than trying to
// mirror the recall path's exact tag/scope semantics.
function hasMustFollowTagCandidate(audrey: Audrey): boolean {
  const row = audrey.db
    .prepare(`SELECT 1 FROM episodes WHERE tags LIKE '%"must-follow"%' LIMIT 1`)
    .get();
  return Boolean(row);
}

function recommendationFromWarning(warning: PreflightWarning): string {
  if (warning.recommended_action) return warning.recommended_action;
  switch (warning.type) {
    case 'recent_failure':
      return 'Review the prior failure before running the same tool again.';
    case 'must_follow':
      return 'Apply the must-follow memory before acting.';
    case 'risk':
      return 'Mitigate the remembered risk before proceeding.';
    case 'procedure':
      return 'Use the remembered procedure as the execution path.';
    case 'contradiction':
      return 'Resolve or scope the contradiction before relying on either claim.';
    case 'uncertain':
      return 'Treat the low-confidence memory as a check, not as settled truth.';
    case 'memory_health':
      return 'Repair memory health before relying on recall-sensitive decisions.';
  }
}

function buildSummary(decision: PreflightDecision, warnings: PreflightWarning[]): string {
  if (warnings.length === 0) {
    return 'No relevant memory risks, prior failures, or must-follow procedures were found.';
  }

  const high = warnings.filter(w => w.severity === 'high').length;
  const medium = warnings.filter(w => w.severity === 'medium').length;
  const parts = [`${warnings.length} memory signal${warnings.length === 1 ? '' : 's'}`];
  if (high > 0) parts.push(`${high} high severity`);
  if (medium > 0) parts.push(`${medium} medium severity`);
  return `${decision === 'block' ? 'Blocked' : 'Caution'}: ${parts.join(', ')} found before acting.`;
}

export async function buildPreflight(
  audrey: Audrey,
  action: string,
  options: PreflightOptions = {},
): Promise<MemoryPreflight> {
  if (!isNonEmptyText(action)) {
    throw new Error('action must be a non-empty string');
  }
  const scope = resolveMemoryScope(options.scope, 'agent');
  const agent = requireAgent(options.agent, audrey.agent);
  const trimmedAction = action.trim();
  const actionKey = guardActionKey({
    tool: options.tool,
    action: trimmedAction,
    actionDigest: options.actionDigest,
    cwd: options.cwd,
    files: options.files,
  });
  const queryAction = shorten(redact(trimmedAction.slice(0, 6400)).text, 1600);

  const queryParts = [
    `${queryAction}\naction_sha256:${actionKey}`,
    options.tool ? `tool:${options.tool}` : '',
    options.cwd ? `cwd:${options.cwd}` : '',
  ].filter(Boolean);
  const query = queryParts.join('\n');
  // recentFailureWindowHours/failureLimit let this single capsule call answer the
  // tool-failure question at the width Guard needs (see events.ts), instead
  // of buildPreflight running its own separate recentFailures() scan below.
  const capsule = await audrey.capsule(query, {
    limit: options.limit ?? 12,
    budgetChars: options.budgetChars ?? 3000,
    mode: options.mode ?? 'conservative',
    recentChangeWindowHours: options.recentChangeWindowHours ?? 72,
    recentFailureWindowHours: options.recentFailureWindowHours ?? 168,
    failureLimit: 20,
    includeRisks: true,
    includeContradictions: true,
    scope,
    agent,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.actionSignatures ? { actionSignatures: options.actionSignatures } : {}),
    recall: { scope, agent },
    projectNamespace: options.projectNamespace,
  });

  const warnings: PreflightWarning[] = [];
  const seen = new Set<string>();
  const includeStatus = options.includeStatus ?? true;
  const status = includeStatus ? audrey.memoryStatus() : undefined;

  if (status && !status.healthy) {
    addWarning(warnings, seen, {
      type: 'memory_health',
      severity: 'high',
      message: 'Audrey memory index is unhealthy; recall may be incomplete or stale.',
      reason: 'memoryStatus().healthy is false.',
      recommended_action: 'Run audrey status and audrey reembed before depending on memory.',
    });
  } else if (status?.reembed_recommended) {
    addWarning(warnings, seen, {
      type: 'memory_health',
      severity: 'medium',
      message: 'Audrey recommends re-embedding before recall-sensitive work.',
      reason: 'memoryStatus().reembed_recommended is true.',
      recommended_action: 'Run audrey reembed during a safe maintenance window.',
    });
  }

  for (const error of capsule.recall_errors ?? []) {
    addWarning(warnings, seen, {
      type: 'memory_health',
      severity: 'high',
      message: `Audrey recall degraded while building preflight: ${error.type} ${error.stage} failed.`,
      reason: shorten(error.message, 220),
      evidence_id: `recall:${error.type}:${error.stage}`,
      recommended_action:
        'Run audrey status and repair the degraded recall path before relying on Guard.',
    });
  }

  // The capsule's own recall can rank a must-follow memory below its top-K
  // cutoff even when one exists, so the must_follow section alone does not
  // prove the set is complete — finding one rule says nothing about a
  // second ranked below the cutoff, hence the fallback sweep below runs
  // whenever tagged rules exist at all, deduped against what the capsule
  // already surfaced. It is a full embed + KNN + confidence-scoring pass,
  // so it must not run on every routine action (the common case is no
  // tagged rules anywhere). hasMustFollowTagCandidate() gates it on a
  // cheap existence check first.
  const existingMustFollowIds = new Set(capsule.sections.must_follow.map(entry => entry.memory_id));
  try {
    if (hasMustFollowTagCandidate(audrey)) {
      const taggedMustFollow = await audrey.recall(query, {
        limit: 50,
        minConfidence: 0.01,
        tags: ['must-follow'],
        scope,
        agent,
      });
      const trustedResults = taggedMustFollow
        .filter(result => !existingMustFollowIds.has(result.id) && result.grounding !== 'broken')
        .filter(
          result =>
            !options.projectNamespace ||
            memoryIdBelongsToProject(audrey, result.id, options.projectNamespace, new Set(), agent),
        )
        .map(result => ({ result, trust: controlTrustForResult(audrey, result) }))
        .filter(candidate => candidate.trust !== 'untrusted');
      for (const { result, trust } of trustedResults.slice(0, 5)) {
        addWarning(
          warnings,
          seen,
          warningFromTaggedRecall(result, trust, 'Apply this must-follow rule before acting.'),
        );
      }
    }
  } catch (err: unknown) {
    // This sweep exists precisely because the capsule can rank a
    // must-follow memory below its cutoff, so losing it silently means
    // Guard misses the one control directive it was asked to enforce and
    // says nothing. The capsule's own recall_errors do not cover this
    // path: it has its own recall call and its own per-result context
    // read, either of which can fail on their own.
    addWarning(warnings, seen, {
      type: 'memory_health',
      severity: 'high',
      message: 'Audrey could not complete the must-follow control sweep; rules may be missing.',
      reason: shorten(err instanceof Error ? err.message : String(err), 220),
      evidence_id: 'recall:must-follow-sweep',
      recommended_action:
        'Run audrey status and repair the degraded recall path before relying on Guard.',
    });
  }

  for (const entry of capsule.sections.must_follow) {
    // 'untrusted' control tags are not a control directive at all — the
    // capsule should already exclude them from this section, but Guard's
    // own anti-poisoning check must not depend on that alone.
    if (entry.trust === 'untrusted') continue;
    addWarning(
      warnings,
      seen,
      warningFromEntry(
        'must_follow',
        entry.trust === 'verified' ? 'high' : 'medium',
        entry,
        'Apply this must-follow rule before acting.',
        entry.trust,
      ),
    );
  }

  // matchingFailures reuses the tool-failure patterns the capsule call above
  // already fetched (recentFailureWindowHours/failureLimit sized to match Guard's
  // needs) instead of running a second, separately-parameterized
  // recentFailures() scan — that scan is expensive enough on a large event
  // table that doubling it is material on every guarded tool call.
  const matchingFailures: FailurePattern[] = [];
  for (const entry of capsule.sections.risks) {
    const toolFailure = isToolFailureEntry(entry);
    if (toolFailure) {
      const failedTool = toolFromFailureEntry(entry);
      if (!matchesToolOrAction(action, options.tool, failedTool)) continue;
      if (entry.failure_pattern) matchingFailures.push(entry.failure_pattern);
    }
    addWarning(
      warnings,
      seen,
      warningFromEntry(
        toolFailure ? 'recent_failure' : 'risk',
        toolFailure ? 'medium' : 'high',
        entry,
        'Mitigate this remembered risk before proceeding.',
      ),
    );
  }

  for (const entry of capsule.sections.procedures) {
    addWarning(
      warnings,
      seen,
      warningFromEntry('procedure', 'info', entry, 'Use this remembered procedure as guidance.'),
    );
  }

  // Medium, not high: contradictions are opened automatically by post-encode
  // validation with no human in the loop, and the capsule surfaces every open
  // one regardless of the action. At high they would hard-block strict-mode
  // sessions until someone runs resolve-truth.
  for (const entry of capsule.sections.contradictions) {
    addWarning(
      warnings,
      seen,
      warningFromEntry(
        'contradiction',
        'medium',
        entry,
        'Resolve or scope this contradiction before acting.',
      ),
    );
  }

  for (const entry of capsule.sections.uncertain_or_disputed) {
    // A lesson drawn from past failures informs, it does not caution: the
    // failure records it came from are matched to the action above.
    if (entry.derived_from) {
      if (entry.memory_type === 'procedural') {
        addWarning(
          warnings,
          seen,
          warningFromEntry('procedure', 'info', entry, 'Check this against the current state.'),
        );
      }
      continue;
    }
    addWarning(
      warnings,
      seen,
      warningFromEntry(
        'uncertain',
        'medium',
        entry,
        'Treat this as uncertain context and verify before relying on it.',
      ),
    );
  }

  warnings.sort((a, b) => SEVERITY_SCORE[b.severity] - SEVERITY_SCORE[a.severity]);
  const riskScore = warnings.reduce(
    (score, warning) => Math.max(score, SEVERITY_SCORE[warning.severity]),
    0,
  );
  const hasHigh = warnings.some(w => w.severity === 'high');
  const hasMedium = warnings.some(w => w.severity === 'medium');
  const decision: PreflightDecision =
    options.strict && hasHigh ? 'block' : hasHigh || hasMedium ? 'caution' : 'go';
  const verdict = decision === 'go' ? 'clear' : decision === 'block' ? 'blocked' : 'caution';

  const recommendedActions = [...new Set(warnings.map(recommendationFromWarning))];
  if (decision === 'block') {
    recommendedActions.unshift(
      'Do not proceed until the high-severity memory warning is addressed.',
    );
  }
  const evidenceIds = [
    ...new Set(warnings.map(w => w.evidence_id).filter((id): id is string => Boolean(id))),
  ];

  const preflightEvent =
    options.recordEvent && options.tool
      ? audrey.observeTool({
          event: 'PreToolUse',
          tool: options.tool,
          sessionId: options.sessionId,
          actorAgent: agent,
          input: { action: trimmedAction, tool: options.tool },
          outcome: 'unknown',
          cwd: options.cwd,
          files: options.files,
          metadata: {
            preflight_decision: decision,
            preflight_warning_count: warnings.length,
            preflight_evidence_ids: evidenceIds,
            audrey_guard_action_key: actionKey,
          },
        }).event
      : undefined;

  return {
    action: trimmedAction,
    query,
    tool: options.tool,
    cwd: options.cwd,
    generated_at: new Date().toISOString(),
    decision,
    verdict,
    ok_to_proceed: decision !== 'block',
    risk_score: Number(riskScore.toFixed(2)),
    summary: buildSummary(decision, warnings),
    warnings,
    recent_failures: matchingFailures,
    ...(status ? { status } : {}),
    recommended_actions: recommendedActions,
    evidence_ids: evidenceIds,
    ...(preflightEvent ? { preflight_event_id: preflightEvent.id } : {}),
    ...(options.includeCapsule === false ? {} : { capsule }),
  };
}
