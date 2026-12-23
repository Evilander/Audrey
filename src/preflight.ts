import { memoryIdBelongsToProject } from './project-memory.js';
import type { Audrey } from './audrey.js';
import { guardActionKey } from './action-key.js';
import {
  isAutopilotFailureEpisode,
  type CapsuleEntry,
  type CapsuleMode,
  type MemoryCapsule,
} from './capsule.js';
import { sourceReliability } from './confidence.js';
import { refreshVectorRow } from './db.js';
import { recordedCommands, type FailurePattern } from './events.js';
import { groundingForMemories } from './grounding.js';
import { projectNamespace } from './project.js';
import { redact } from './redact.js';
import {
  applyRule,
  compileRule,
  withoutPrerequisites,
  type CommandHistory,
  type CompiledRule,
  type RuleAction,
} from './rule-match.js';
import {
  controlTrustFor,
  STATED_IN_CONTEXT_KEY,
  TRUST_CONTEXT_KEY,
  USER_VERIFIED_TRUST,
  type ControlTrust,
} from './trust.js';
import type { MemoryStatusResult, RecallOptions } from './types.js';
import { requireAgent, resolveMemoryScope, safeJsonParse } from './utils.js';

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
  /**
   * The shell command in full, when `action` only describes it. Rules are
   * matched against it; it is not stored.
   */
  command?: string;
}

export interface PreflightWarning {
  type: PreflightWarningType;
  severity: PreflightSeverity;
  message: string;
  reason: string;
  evidence_id?: string;
  recommended_action?: string;
  /** The rule holds only until the user agrees to the action. */
  needs_approval?: boolean;
  /** Whether the rule forbids the action is not known: part of it could not be read. */
  unread?: boolean;
}

/** A must-follow rule Guard cannot tie to any action, so it is never enforced. */
export interface UnenforceableRule {
  memory_id: string;
  content: string;
  reason: string;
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
  unenforceable_rules?: UnenforceableRule[];
  recent_failures: FailurePattern[];
  status?: MemoryStatusResult;
  recommended_actions: string[];
  evidence_ids: string[];
  preflight_event_id?: string;
  capsule?: MemoryCapsule;
}

// How far back a prerequisite may have run and still count: a build from last
// week says nothing about today's deploy.
const PREREQUISITE_WINDOW_MS = 24 * 60 * 60 * 1000;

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
  // As recorded. The id and the text hold a shortened form fit for printing.
  if (entry.failure_pattern?.tool_name) return entry.failure_pattern.tool_name;
  const fromId = entry.memory_id.match(/^failure:([^:]+):/)?.[1];
  if (fromId) return fromId;
  return (
    entry.content.match(/^Tool failure: ([^\s]+) failed\b/)?.[1] ??
    entry.content.match(/^([^\s]+) failed\b/)?.[1]
  );
}

function isToolFailureEntry(entry: CapsuleEntry): boolean {
  if (entry.memory_type === 'tool_failure') return true;
  // Only Autopilot-learned failure episodes (tool-result source) are matched
  // by tool. A user-authored memory that happens to carry the tag is a risk
  // like any other.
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

interface ControlRule {
  id: string;
  content: string;
  trust: ControlTrust;
  /** Something it names is gone, so what it asks for first cannot be done. */
  broken: boolean;
  /** Where it was stated, if the user may not have typed it. */
  statedIn?: string;
}

/**
 * Turns the rules in force into warnings for the ones this action breaks. A
 * rule about something else says nothing here, however trusted it is.
 */
function applyControlRules(
  rules: ControlRule[],
  action: RuleAction,
  history: CommandHistory,
): { warnings: PreflightWarning[]; unenforceable: UnenforceableRule[] } {
  const warnings: PreflightWarning[] = [];
  const unenforceable: UnenforceableRule[] = [];
  for (const rule of rules) {
    const whole = compileRule(rule.content);
    const compiled = rule.broken ? withoutPrerequisites(whole) : whole;
    if (rule.broken && compiled.constraints.length === 0) continue;
    if (compiled.constraints.length === 0) {
      unenforceable.push({
        memory_id: rule.id,
        content: shorten(rule.content),
        reason: 'The rule names no command, file or operation Guard can check an action against.',
      });
      continue;
    }
    const verdict = applyRule(compiled, action, history);
    if (verdict.outcome === 'unrelated' || verdict.outcome === 'met') continue;
    warnings.push({
      type: 'must_follow',
      severity: verdict.outcome !== 'reminds' && rule.trust === 'verified' ? 'high' : 'medium',
      message: shorten(rule.content),
      reason: `This must-follow rule ${verdict.unread ? 'may apply' : 'applies'} to the action. ${trustNote(rule.trust)}`,
      evidence_id: rule.id,
      recommended_action: verdict.advice ?? 'Apply this must-follow rule before acting.',
      ...(verdict.outcome === 'asks' ? { needs_approval: true } : {}),
      ...(verdict.unread ? { unread: true } : {}),
    });
  }
  return { warnings, unenforceable };
}

interface ControlRuleRow {
  id: string;
  content: string;
  source: string;
  context: string | null;
  created_at: string;
}

/** Whether the rule was recorded for a project other than the one at `cwd`. */
function belongsToOtherProject(rawContext: string | null, cwd: string | undefined): boolean {
  if (!cwd || !rawContext) return false;
  try {
    const context = JSON.parse(rawContext) as Record<string, unknown> | null;
    return (
      typeof context?.projectNamespace === 'string' &&
      context.autopilotScope !== 'global' &&
      context.projectNamespace !== projectNamespace(cwd)
    );
  } catch {
    return false;
  }
}

interface RuleScope extends Pick<PreflightOptions, 'projectNamespace' | 'cwd'> {
  agent: string;
  shared: boolean;
  /** Include the rules nobody has confirmed, which are never enforced. */
  unconfirmed?: boolean;
  /** Leaves out a rule by its text, before anything else about it is looked up. */
  concerns?: (content: string) => boolean;
}

/**
 * Every trusted must-follow rule in force here. They are read by tag rather
 * than recalled: recall ranks by similarity and then cuts off, so a rule about
 * this very action can sit below the cutoff, and each routine action would pay
 * for a second embedding and search. Only `must-follow` has that guarantee and
 * the partial index that makes it cheap. `capsuleIds` adds the rules under the
 * capsule's other control tags (`never`, `policy`, …) that recall returned.
 */
function loadControlRules(audrey: Audrey, capsuleIds: string[], options: RuleScope): ControlRule[] {
  const rows = audrey.db
    .prepare(
      // The unary plus keeps the planner off the agent index, which would walk
      // every memory the agent has.
      `SELECT id, content, source, context, created_at FROM episodes
       WHERE id IN (
           SELECT id FROM episodes WHERE tags LIKE '%"must-follow"%'
           UNION SELECT value FROM json_each(@capsuleIds)
         )
         AND superseded_by IS NULL AND "private" = 0
         ${options.shared ? '' : 'AND +agent = @agent'}
       ORDER BY created_at DESC, id DESC`,
    )
    .all({
      capsuleIds: JSON.stringify(capsuleIds),
      agent: options.agent,
    }) as ControlRuleRow[];
  const { concerns } = options;
  const chosen = concerns ? rows.filter(row => concerns(row.content)) : rows;
  if (chosen.length === 0) return [];
  const grounding = groundingForMemories(
    audrey.db,
    chosen.map(row => row.id),
  );
  return chosen.flatMap(row => {
    // An untrusted tag is a claim, not a control directive.
    const trust = controlTrustFor({
      source: row.source,
      context: row.context,
      createdAt: row.created_at,
    });
    if (trust === 'untrusted' && !options.unconfirmed) return [];
    const inScope = options.projectNamespace
      ? memoryIdBelongsToProject(audrey, row.id, options.projectNamespace, new Set(), options.agent)
      : !belongsToOtherProject(row.context, options.cwd);
    if (!inScope) return [];
    const broken = grounding.get(row.id)?.state === 'broken';
    const statedIn = parsedContext(row.context)[STATED_IN_CONTEXT_KEY];
    return [
      {
        id: row.id,
        content: row.content,
        trust,
        broken,
        ...(typeof statedIn === 'string' ? { statedIn } : {}),
      },
    ];
  });
}

function parsedContext(context: string | null): Record<string, unknown> {
  const parsed = safeJsonParse<unknown>(context, {});
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

/** The commands recorded in the project at `cwd` that may meet a prerequisite. */
function commandHistory(audrey: Audrey, cwd: string | undefined): CommandHistory {
  const recorded = new Map<boolean, string[][]>();
  return sinceLastEdit => {
    const commands =
      recorded.get(sinceLastEdit) ??
      recordedCommands(audrey.db, {
        since: new Date(Date.now() - PREREQUISITE_WINDOW_MS).toISOString(),
        cwd,
        sinceLastEdit,
      });
    recorded.set(sinceLastEdit, commands);
    return commands;
  };
}

/**
 * Whether a rule in force stops an action that only looks at something. Such an
 * action skips the rest of Guard, so this has to cost next to nothing: one
 * indexed read, and the text of the rules it returns.
 */
export function ruleStopsLook(
  audrey: Audrey,
  action: RuleAction,
  scope: Pick<PreflightOptions, 'projectNamespace'> & { agent: string; shared: boolean },
): boolean {
  const history = commandHistory(audrey, action.cwd);
  const stops = (rule: CompiledRule): boolean =>
    ['asks', 'blocks'].includes(applyRule(rule, action, history).outcome);
  return loadControlRules(audrey, [], {
    ...scope,
    cwd: action.cwd,
    concerns: content => stops(compileRule(content)),
  }).some(
    ({ trust, broken, content }) =>
      trust === 'verified' && (!broken || stops(withoutPrerequisites(compileRule(content)))),
  );
}

export interface StatedRule {
  memory_id: string;
  content: string;
  agent: string;
  /** Guard holds actions to it. False until it is confirmed, or if it names nothing to check. */
  enforced: boolean;
  /** The user typed it where that shows, or has confirmed it. */
  confirmed: boolean;
  /** Where an unconfirmed rule was found. Written by whoever saved it. */
  stated_in?: string;
}

/** The must-follow rules of the project at `cwd`, confirmed or not, whichever agent holds them. */
export function statedRules(audrey: Audrey, cwd: string): StatedRule[] {
  const agents = audrey.db
    .prepare(`SELECT DISTINCT agent FROM episodes WHERE tags LIKE '%"must-follow"%' ORDER BY agent`)
    .all() as Array<{ agent: string }>;
  const scope = {
    projectNamespace: projectNamespace(cwd),
    cwd,
    shared: false,
    unconfirmed: true,
  };
  return agents.flatMap(({ agent }) =>
    loadControlRules(audrey, [], { ...scope, agent }).map(rule => {
      const confirmed = rule.trust === 'verified';
      const compiled = compileRule(rule.content);
      const { constraints } = rule.broken ? withoutPrerequisites(compiled) : compiled;
      return {
        memory_id: rule.id,
        content: rule.content,
        agent,
        enforced: confirmed && constraints.length > 0,
        confirmed,
        ...(!confirmed && rule.statedIn ? { stated_in: rule.statedIn } : {}),
      };
    }),
  );
}

/**
 * Makes a stated rule one Guard enforces, on the word of the person who asked
 * for it. The caller has established that there is one.
 */
export function confirmRule(audrey: Audrey, id: string, now = new Date()): void {
  audrey.db.transaction(() => {
    const row = audrey.db.prepare('SELECT context FROM episodes WHERE id = ?').get(id) as
      { context: string | null } | undefined;
    const context = {
      ...parsedContext(row?.context ?? null),
      [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST,
      confirmedAt: now.toISOString(),
    };
    audrey.db
      .prepare(
        `UPDATE episodes SET context = ?, source = 'told-by-user', source_reliability = ?
         WHERE id = ?`,
      )
      .run(JSON.stringify(context), sourceReliability('told-by-user'), id);
    // The vector index keeps a copy of the source.
    refreshVectorRow(audrey.db, 'episodes', id);
  })();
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
    // The decision below reads these. Relevant facts must not take their budget.
    prioritySections: ['must_follow', 'risks', 'contradictions', 'procedures'],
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

  const ruleAction: RuleAction = {
    tool: options.tool,
    action: trimmedAction,
    command: options.command,
    files: options.files,
    cwd: options.cwd,
  };
  let unenforceable: UnenforceableRule[] = [];
  const judgedAsRule = new Set<string>();
  try {
    const rules = loadControlRules(
      audrey,
      capsule.sections.must_follow.map(entry => entry.memory_id),
      {
        projectNamespace: options.projectNamespace,
        cwd: options.cwd,
        agent,
        shared: scope === 'shared',
      },
    );
    const applied = applyControlRules(rules, ruleAction, commandHistory(audrey, options.cwd));
    for (const warning of applied.warnings) addWarning(warnings, seen, warning);
    unenforceable = applied.unenforceable;
    for (const rule of rules) judgedAsRule.add(rule.id);
    for (const rule of unenforceable) judgedAsRule.delete(rule.memory_id);
  } catch (err: unknown) {
    // Losing the rules silently means Guard misses the one control
    // directive it was asked to enforce and says nothing. The capsule's own
    // recall_errors do not cover this read.
    addWarning(warnings, seen, {
      type: 'memory_health',
      severity: 'high',
      message: 'Audrey could not check the must-follow rules; some may be missing.',
      reason: shorten(err instanceof Error ? err.message : String(err), 220),
      evidence_id: 'recall:must-follow-rules',
      recommended_action:
        'Run audrey status and repair the degraded recall path before relying on Guard.',
    });
  }

  // matchingFailures reuses the tool-failure patterns the capsule call above
  // already fetched (recentFailureWindowHours/failureLimit sized to match Guard's
  // needs) instead of running a second, separately-parameterized
  // recentFailures() scan — that scan is expensive enough on a large event
  // table that doubling it is material on every guarded tool call.
  const matchingFailures: FailurePattern[] = [];
  for (const entry of capsule.sections.risks) {
    // A rule that also carries a risk tag has had its verdict. Judging it
    // again as a risk would block an action whose prerequisite has been met.
    if (judgedAsRule.has(entry.memory_id)) continue;
    const toolFailure = isToolFailureEntry(entry);
    if (toolFailure) {
      const failedTool = toolFromFailureEntry(entry);
      if (!matchesToolOrAction(action, options.tool, failedTool)) continue;
      if (entry.failure_pattern) matchingFailures.push(entry.failure_pattern);
    }
    // Medium, however trusted: a risk says what can go wrong and names nothing
    // that would clear it. What must not happen is written as a rule.
    addWarning(
      warnings,
      seen,
      warningFromEntry(
        toolFailure ? 'recent_failure' : 'risk',
        'medium',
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
    ...(unenforceable.length > 0 ? { unenforceable_rules: unenforceable } : {}),
    recent_failures: matchingFailures,
    ...(status ? { status } : {}),
    recommended_actions: recommendedActions,
    evidence_ids: evidenceIds,
    ...(preflightEvent ? { preflight_event_id: preflightEvent.id } : {}),
    ...(options.includeCapsule === false ? {} : { capsule }),
  };
}
