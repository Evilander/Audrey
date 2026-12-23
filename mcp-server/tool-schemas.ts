/**
 * Descriptions and Zod tool-input schemas for the MCP memory tools. These are
 * pure declarations consumed by the MCP server registration in index.ts and
 * re-exported from there for tests and embedders.
 */
import { z } from 'zod';
import { importSnapshotSchema } from '../src/import.js';
import {
  MAX_MEMORY_CONTENT_LENGTH,
  VALID_SOURCES,
  VALID_TYPES,
  isNonEmptyText,
} from './tool-validation.js';

// What a connected model reads when choosing a tool. Every session pays for
// this text in context, so say only what a caller needs: what the tool does,
// when to use it, what it changes and which arguments matter.
export const TOOL_DESCRIPTIONS = {
  memory_encode:
    "Save a fact, decision or lesson to this project's memory (context.cwd picks another). Known secret formats are redacted. A must-follow tag creates no enforced rule, and global-preference needs AUDREY_ENABLE_ADMIN_TOOLS=1.",
  memory_recall:
    'Look something up: ranked matches from every project and, unless scope is "agent", every agent. Leaves out private and dormant memories. Changes only retrieval counts.',
  memory_consolidate:
    'Turn groups of similar episodes into semantic or procedural memories for this agent. Deletes nothing. An LLM provider, if set, receives non-private episode text. memory_dream includes this.',
  memory_introspect:
    'Count what is stored across all agents: memories by type, causal links, dormant items, contradictions and consolidation runs. Reads only. For index health use memory_status.',
  memory_ground:
    "Check that paths and package scripts this agent's memories name for a project (cwd) still exist, for example after renames. A memory with a broken claim ranks lower and is labelled, not deleted.",
  memory_resolve_truth:
    'Have the configured LLM settle an open contradiction listed by memory_capsule: one claim supersedes the other, or both stand under conditions. Changes both. Needs an LLM provider; refuses private claims.',
  memory_export:
    'Return the whole store as one JSON snapshot for backup or memory_import: all agents, private memories and the event log, so it can be very large. Reads only. Needs AUDREY_ENABLE_ADMIN_TOOLS=1.',
  memory_import:
    'Load a memory_export snapshot into an empty store and embed it again. A store holding any memory or logged tool event is refused. Needs AUDREY_ENABLE_ADMIN_TOOLS=1.',
  memory_forget:
    "Remove one memory by id or query (give exactly one). It is hidden but kept, as is anything consolidated from it, unless purge=true, which hard-deletes it and, for an episode, what was built from it. A source episode of a consolidated memory goes with it only if one holds the other or a whole sentence of it. The result names the sources that stay and what else holds, or may hold, the text. A query removes only the closest match above min_similarity, among this agent's memories unless all_agents is true. Needs AUDREY_ENABLE_ADMIN_TOOLS=1.",
  memory_validate:
    "After acting on a recalled memory, report it used, helpful or wrong. Adjusts its salience and counters, which affects ranking; deletes nothing. Only this agent's memories can be rated.",
  memory_decay:
    "Make this agent's consolidated memories that fall under the confidence threshold dormant, which hides them from recall. Leaves episodes alone and deletes nothing. memory_dream includes this.",
  memory_status:
    'Store health: search index coverage, embedding warmup and errors from the last recall. Use when recall looks empty or wrong; for counts use memory_introspect. Reads only.',
  memory_reflect:
    'At the end of a session worth keeping, have the configured LLM pick lasting memories from the turns you pass and save them to this project, never globally. Known secret formats are redacted first. Saves nothing without an LLM provider.',
  memory_dream:
    'Maintenance for this agent: memory_consolidate, then memory_decay. Deletes nothing. An LLM provider, if set, receives non-private episode text.',
  memory_greeting:
    'Session-start overview when hooks have not injected memory: recent, principles, unresolved, mood and private (identity) entries from all projects, this agent only unless scope is "shared". Reads only, except that context adds matches and raises their retrieval counts.',
  memory_observe_tool:
    "Log a tool call and its outcome, without creating a memory, where Audrey's hooks are not installed. Keeps hashes of input and output plus the error and first output line, redacted; whole payloads only with retain_details. Failures show in memory_recent_failures and memory_capsule.",
  memory_recent_failures:
    'See what has been failing: tools with no success since, with count, last error and times. Any later success of a tool clears its earlier failures. This agent only, 7 days back by default; cwd narrows to one project. Reads only.',
  memory_capsule:
    'Briefing for a task when hooks have not injected memory: matches for the query sorted into rules, facts, preferences, procedures, risks (with recent tool failures) and contradictions. This agent only unless scope is "shared". Memories come from all projects; cwd narrows only tool failures. Changes only retrieval counts.',
  memory_preflight:
    'Check a planned action against memory: go, caution or block (block only if strict), with warnings. Gives no receipt and does not block repeated failures as memory_guard_before does. Logs an event only if record_event is true and tool is given.',
  memory_guard_before:
    "Before a side effect that Audrey's hooks do not guard, check it and open a receipt. Pass the exact command as action, with tool and cwd, so that repeating a recent failure can be blocked (acknowledge_prior_failure overrides that). Logs an event. Nothing enforces a block, so do not run a blocked action. Afterwards call memory_guard_after.",
  memory_guard_after:
    "Log a guarded action's outcome, once per receipt_id, and apply any evidence_feedback to the cited memories. Set outcome (default unknown): only a logged failure can block a repeat. With success_checks, pass output. Success on a blocked receipt needs override_reason and is refused after a repeat-failure block.",
  memory_reflexes:
    'The memory_preflight check as short trigger-and-response rules marked guide, warn or block, for when you want instructions rather than a report. Gives no receipt. Logs an event only if record_event is true and tool is given.',
  memory_promote:
    "Write this project's well-supported consolidated memories as Claude Code rules (.claude/rules/*.md). all_projects adds those from elsewhere. Lists candidates only, unless dry_run is false, or yes is true and dry_run unset. project_dir must be inside the server's working directory or AUDREY_PROMOTE_ROOTS. Needs AUDREY_ENABLE_ADMIN_TOOLS=1.",
} as const;

export const memoryEncodeToolSchema = {
  content: z
    .string()
    .max(MAX_MEMORY_CONTENT_LENGTH)
    .refine(isNonEmptyText, 'Content must not be empty')
    .describe('The memory content to encode'),
  source: z.enum(VALID_SOURCES).describe('Source type of the memory'),
  tags: z.array(z.string()).optional().describe('Optional tags for categorization'),
  salience: z.number().min(0).max(1).optional().describe('Importance weight 0-1'),
  context: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Situational context as key-value pairs (e.g., {task: "debugging", domain: "payments"})',
    ),
  affect: z
    .object({
      valence: z
        .number()
        .min(-1)
        .max(1)
        .optional()
        .describe('Emotional valence: -1 (very negative) to 1 (very positive)'),
      arousal: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Emotional arousal: 0 (calm) to 1 (highly activated)'),
      label: z
        .string()
        .optional()
        .describe('Human-readable emotion label (e.g., "curiosity", "frustration", "relief")'),
    })
    .optional()
    .describe('Emotional affect - how this memory feels'),
  private: z
    .boolean()
    .optional()
    .describe('If true, memory is only visible to the AI and excluded from public recall results'),
  wait_for_consolidation: z
    .boolean()
    .optional()
    .describe(
      'If true, wait for post-encode validation/interference/resonance work before returning. Defaults to false.',
    ),
};

export const memoryRecallToolSchema = {
  query: z.string().describe('Search query to match against memories'),
  limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10)'),
  types: z.array(z.enum(VALID_TYPES)).optional().describe('Memory types to search'),
  min_confidence: z.number().min(0).max(1).optional().describe('Minimum confidence threshold'),
  tags: z.array(z.string()).optional().describe('Only return episodic memories with these tags'),
  sources: z
    .array(z.enum(VALID_SOURCES))
    .optional()
    .describe('Only return episodic memories from these sources'),
  after: z.string().optional().describe('Only return memories created after this ISO date'),
  before: z.string().optional().describe('Only return memories created before this ISO date'),
  context: z
    .record(z.string(), z.string())
    .optional()
    .describe('Retrieval context - memories encoded in matching context get boosted'),
  mood: z
    .object({
      valence: z
        .number()
        .min(-1)
        .max(1)
        .optional()
        .describe('Current emotional valence: -1 (negative) to 1 (positive)'),
      arousal: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Current arousal: 0 (calm) to 1 (activated)'),
    })
    .optional()
    .describe('Current mood - boosts recall of memories encoded in similar emotional state'),
  retrieval: z
    .enum(['hybrid', 'vector'])
    .optional()
    .describe(
      'Retrieval strategy. hybrid is the default (vector + FTS/BM25 fusion); vector bypasses FTS for lower latency but loses lexical exact-match signal.',
    ),
  scope: z
    .enum(['agent', 'shared'])
    .optional()
    .describe(
      'agent restricts recall to this MCP server agent identity. shared searches the whole store. Defaults to shared for backward compatibility.',
    ),
};

export const memoryImportToolSchema = {
  snapshot: importSnapshotSchema.describe('A validated snapshot from memory_export'),
};

export const memoryForgetToolSchema = {
  id: z.string().optional().describe('ID of the memory to forget'),
  query: z
    .string()
    .optional()
    .describe('Semantic query to find and forget the closest matching memory'),
  min_similarity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Minimum similarity for query-based forget (default 0.9)'),
  purge: z
    .boolean()
    .optional()
    .describe('Hard-delete the memory permanently (default false, soft-delete)'),
  all_agents: z
    .boolean()
    .optional()
    .describe(
      'Widen the query match across every agent namespace instead of only this server agent (default false). Admin-only cleanup escape hatch.',
    ),
};

export const memoryValidateToolSchema = {
  id: z.string().describe('ID of the memory to validate'),
  outcome: z
    .enum(['used', 'helpful', 'wrong'])
    .describe(
      'How the memory played out: "used" (referenced without obvious value), "helpful" (drove a correct action — reinforces salience and retrieval), "wrong" (memory was misleading — bumps challenge_count and decreases salience).',
    ),
};

export const memoryPreflightToolSchema = {
  action: z
    .string()
    .refine(isNonEmptyText, 'Action must not be empty')
    .describe('Natural-language description of the action the agent is about to take.'),
  tool: z
    .string()
    .optional()
    .describe('Tool or command family about to be used, e.g. Bash, npm test, Edit, deploy.'),
  session_id: z
    .string()
    .optional()
    .describe('Session identifier for grouping the optional preflight event.'),
  cwd: z
    .string()
    .optional()
    .describe(
      'Working directory for the action. Defaults to CLAUDE_PROJECT_DIR, then the server cwd.',
    ),
  files: z
    .array(z.string())
    .optional()
    .describe('File paths to fingerprint if record_event is true.'),
  strict: z
    .boolean()
    .optional()
    .describe('If true, high-severity memory warnings produce decision=block instead of caution.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Max recall results to consider before preflight categorization.'),
  budget_chars: z
    .number()
    .int()
    .min(200)
    .max(32000)
    .optional()
    .describe('Capsule budget in characters.'),
  mode: z
    .enum(['balanced', 'conservative', 'aggressive'])
    .optional()
    .describe('Underlying capsule mode. Defaults to conservative.'),
  failure_window_hours: z
    .number()
    .int()
    .min(1)
    .max(8760)
    .optional()
    .describe('How far back to check failed tool events. Defaults to 168 hours.'),
  include_status: z
    .boolean()
    .optional()
    .describe('Include memory health in the response and warning calculation. Defaults to true.'),
  record_event: z
    .boolean()
    .optional()
    .describe('Record a redacted PreToolUse event for this preflight. Defaults to false.'),
  include_capsule: z
    .boolean()
    .optional()
    .describe('If false, omit the embedded Memory Capsule from the response.'),
  scope: z
    .enum(['agent', 'shared'])
    .optional()
    .describe(
      'agent restricts memory recall to this server agent identity. shared searches the whole store. Defaults to agent.',
    ),
};

const { record_event: _preflightRecordEvent, ...memoryGuardBeforeFields } =
  memoryPreflightToolSchema;
export const memoryGuardBeforeToolSchema = {
  ...memoryGuardBeforeFields,
  success_checks: z
    .array(
      z
        .object({
          id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
          pointer: z
            .string()
            .max(512)
            .describe(
              'JSON Pointer into the output supplied to memory_guard_after; empty selects the output.',
            ),
          equals: z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]),
          parseJson: z
            .boolean()
            .optional()
            .describe('Parse the selected string as JSON before comparing its scalar value.'),
        })
        .strict(),
    )
    .min(1)
    .max(16)
    .optional()
    .describe(
      'Required result comparisons fixed before execution. A mismatch records failed; an unavailable check prevents a succeeded outcome. Pass the actual output to memory_guard_after.',
    ),
  session_id: z
    .string()
    .optional()
    .describe('Session identifier for grouping the required guard receipt event.'),
  files: z
    .array(z.string())
    .optional()
    .describe('File paths to fingerprint in the required guard receipt.'),
  acknowledge_prior_failure: z
    .boolean()
    .optional()
    .describe(
      'Acknowledge an exact prior failure and request one audited caution-level retry. Does not bypass unrelated Guard blocks.',
    ),
};

export const memoryGuardAfterToolSchema = {
  receipt_id: z
    .string()
    .refine(isNonEmptyText, 'Receipt id must not be empty')
    .describe('Receipt id returned by memory_guard_before.'),
  tool: z
    .string()
    .optional()
    .describe('Tool or command family that completed, e.g. Bash, npm test, Edit, deploy.'),
  session_id: z
    .string()
    .optional()
    .describe('Session identifier for grouping related guard events.'),
  input: z
    .unknown()
    .optional()
    .describe(
      'Tool input. Hashed and never stored raw; redacted metadata is only stored when retain_details is true.',
    ),
  output: z
    .unknown()
    .optional()
    .describe(
      'Tool output. Hashed; unless retain_details is true only its first line is kept, redacted and truncated.',
    ),
  outcome: z
    .enum(['succeeded', 'failed', 'blocked', 'skipped', 'unknown'])
    .optional()
    .describe('Outcome classification'),
  error_summary: z
    .string()
    .optional()
    .describe('Short error description if the action failed. Redacted and truncated to 2 KB.'),
  cwd: z.string().optional().describe('Working directory at the time of the action.'),
  files: z
    .array(z.string())
    .optional()
    .describe('File paths under cwd to fingerprint (size + mtime).'),
  metadata: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Arbitrary structured metadata (redacted before storage).'),
  retain_details: z
    .boolean()
    .optional()
    .describe(
      'If true, redacted input and output payloads are stored alongside hashes. Defaults to false.',
    ),
  evidence_feedback: z
    .record(z.string(), z.enum(['used', 'helpful', 'wrong']))
    .optional()
    .describe('Map of evidence ids from the guard receipt to memory validation outcomes.'),
  override_reason: z
    .string()
    .optional()
    .describe(
      'Reason for recording a succeeded outcome against a Guard receipt that blocked for a ' +
        'reason other than an exact-repeated failure. Not needed for acknowledged exact-failure retries.',
    ),
};

export const memoryReflexesToolSchema = {
  ...memoryPreflightToolSchema,
  include_preflight: z
    .boolean()
    .optional()
    .describe('If true, include the full underlying preflight report.'),
};

export const memoryCapsuleToolSchema = {
  query: z.string().describe('Natural-language query for the turn. Drives what gets surfaced.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Max recall results to consider before categorization.'),
  budget_chars: z
    .number()
    .int()
    .min(200)
    .max(32000)
    .optional()
    .describe('Token budget in characters (defaults to AUDREY_CONTEXT_BUDGET_CHARS or 4000).'),
  mode: z
    .enum(['balanced', 'conservative', 'aggressive'])
    .optional()
    .describe(
      'Capsule mode: conservative = fewer, higher-confidence entries; aggressive = broader sweep.',
    ),
  recent_change_window_hours: z
    .number()
    .int()
    .min(1)
    .max(720)
    .optional()
    .describe('How far back "recent_changes" looks (default 24h).'),
  include_risks: z
    .boolean()
    .optional()
    .describe('Include recent tool failures as risks (default true).'),
  include_contradictions: z
    .boolean()
    .optional()
    .describe('Include open contradictions (default true).'),
  scope: z
    .enum(['agent', 'shared'])
    .optional()
    .describe(
      'agent restricts memory recall to this MCP server agent identity. shared searches the whole store. Defaults to agent.',
    ),
  cwd: z
    .string()
    .optional()
    .describe('Scope tool-failure risks to the project containing this directory.'),
};
