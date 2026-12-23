import type { Audrey } from './audrey.js';
import type { CapsuleEntry, MemoryCapsule } from './capsule.js';
import { absoluteDirectory, recordedNamespace } from './project.js';
import { stripReservedTrustKeys } from './trust.js';
import { dirname } from 'node:path';

// Classification tags such as 'preference' do not imply shared scope. Only
// an explicit global-preference tag or autopilotScope marker bypasses isolation.
const GLOBAL_PREFERENCE_TAGS = new Set(['global-preference']);
const PROJECT_NAMESPACE = /^project:[0-9a-f]{64}$/;
type JsonRecord = Record<string, unknown>;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

function parsedRecord(value: string | null): JsonRecord {
  try {
    const parsed = JSON.parse(value ?? '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : {};
  } catch {
    return {};
  }
}

function stringList(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return value
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);
  }
}

function isGlobalPreferenceTag(tag: unknown): boolean {
  return typeof tag === 'string' && GLOBAL_PREFERENCE_TAGS.has(tag.toLowerCase());
}

function hasGlobalPreferenceTag(tags: readonly string[] | undefined): boolean {
  return Boolean(tags?.some(isGlobalPreferenceTag));
}

/** Which projects a stored memory can surface in under the default scope. */
export type MemoryReach = 'project' | 'global' | 'unscoped';

export interface CallerMemory {
  tags?: string[];
  context?: Record<string, string>;
}

export interface CallerMemoryOptions {
  /** The project to use when the caller does not name one. */
  projectDir?: string;
  /** Set only where the operator has turned on admin tools. */
  allowGlobal?: boolean;
}

export interface PlacedCallerMemory extends CallerMemory {
  reach: MemoryReach;
  /** Tells a caller that asked for a global memory why it did not get one. */
  notice?: string;
}

/**
 * Decides where a memory from outside the process belongs: an MCP tool call,
 * an HTTP request, or a model's reflection on a transcript.
 *
 * The memory is stamped with a project, because one without a project is
 * eligible for no packet. Reaching every project is the operator's decision,
 * so the markers that do it are removed unless admin tools are on. The trust
 * marker is always removed. Autopilot's capture of what the user typed does
 * not come through here, which is how a stated preference stays global.
 */
export function placeCallerMemory(
  memory: CallerMemory,
  options: CallerMemoryOptions = {},
): PlacedCallerMemory {
  let { tags } = memory;
  const context = { ...stripReservedTrustKeys(memory.context) };
  const { projectDir } = options;

  // An HTTP caller's tags have not been validated yet; encode() rejects them.
  const taggedGlobal = Array.isArray(tags) && hasGlobalPreferenceTag(tags);
  const wantsGlobal = taggedGlobal || text(context.autopilotScope) === 'global';
  if (wantsGlobal && !options.allowGlobal) {
    if (taggedGlobal) tags = tags?.filter(tag => !isGlobalPreferenceTag(tag));
    delete context.autopilotScope;
  }

  if (!PROJECT_NAMESPACE.test(context.projectNamespace ?? '')) delete context.projectNamespace;
  // A host that starts its server at the filesystem root has no project.
  const fallback = projectDir && dirname(projectDir) !== projectDir ? projectDir : undefined;
  const cwd = text(context.cwd) ?? (context.projectNamespace ? undefined : fallback);
  if (cwd) {
    context.cwd = absoluteDirectory(cwd, projectDir);
    const namespace = context.projectNamespace ?? recordedNamespace(context.cwd);
    if (namespace) context.projectNamespace = namespace;
  }

  const placed = { tags, context };
  if (wantsGlobal && options.allowGlobal) return { ...placed, reach: 'global' };
  const reach = context.projectNamespace ? 'project' : 'unscoped';
  if (!wantsGlobal) return { ...placed, reach };
  return {
    ...placed,
    reach,
    notice:
      'Not saved as global: a memory that reaches every project needs AUDREY_ENABLE_ADMIN_TOOLS=1 on this server.',
  };
}

export function contextBelongsToProject(context: JsonRecord, namespace: string): boolean {
  if (text(context.autopilotScope) === 'global') return true;
  const storedNamespace = text(context.projectNamespace);
  if (storedNamespace) return storedNamespace === namespace;
  const cwd = text(context.cwd);
  return cwd ? recordedNamespace(cwd) === namespace : false;
}

export function memoryIdBelongsToProject(
  audrey: Audrey,
  memoryId: string,
  namespace: string,
  visited = new Set<string>(),
  agent = audrey.agent,
): boolean {
  if (visited.has(memoryId)) return false;
  visited.add(memoryId);

  const episode = audrey.db
    .prepare('SELECT context, tags FROM episodes WHERE id = ? AND agent = ?')
    .get(memoryId, agent) as { context: string | null; tags: string | null } | undefined;
  if (episode) {
    if (hasGlobalPreferenceTag(stringList(episode.tags))) return true;
    return contextBelongsToProject(parsedRecord(episode.context), namespace);
  }

  const event = audrey.db
    .prepare(
      'SELECT cwd FROM memory_events WHERE id = ? AND (actor_agent IS NULL OR actor_agent = ?)',
    )
    .get(memoryId, agent) as { cwd: string | null } | undefined;
  if (event) return Boolean(event.cwd && recordedNamespace(event.cwd) === namespace);

  for (const table of ['semantics', 'procedures'] as const) {
    const derived = audrey.db
      .prepare(`SELECT evidence_episode_ids FROM ${table} WHERE id = ? AND agent = ?`)
      .get(memoryId, agent) as { evidence_episode_ids: string | null } | undefined;
    if (!derived) continue;
    const evidenceIds = stringList(derived.evidence_episode_ids);
    return (
      evidenceIds.length > 0 &&
      evidenceIds.every(id =>
        memoryIdBelongsToProject(audrey, id, namespace, new Set(visited), agent),
      )
    );
  }

  const contradiction = audrey.db
    .prepare('SELECT claim_a_id, claim_b_id FROM contradictions WHERE id = ?')
    .get(memoryId) as { claim_a_id: string; claim_b_id: string } | undefined;
  return Boolean(
    contradiction &&
    [contradiction.claim_a_id, contradiction.claim_b_id].every(id =>
      memoryIdBelongsToProject(audrey, id, namespace, new Set(visited), agent),
    ),
  );
}

function failureEntryBelongsToProject(
  audrey: Audrey,
  entry: CapsuleEntry,
  namespace: string,
  agent = audrey.agent,
): boolean {
  if (!entry.created_at) return false;
  const rows = audrey.db
    .prepare(
      `
    SELECT cwd FROM memory_events
    WHERE created_at = ? AND actor_agent = ? AND outcome = 'failed'
  `,
    )
    .all(entry.created_at, agent) as Array<{ cwd: string | null }>;
  return rows.some(row => Boolean(row.cwd && recordedNamespace(row.cwd) === namespace));
}

export function entryBelongsToProject(
  audrey: Audrey,
  entry: CapsuleEntry,
  namespace: string,
  agent = audrey.agent,
): boolean {
  if (hasGlobalPreferenceTag(entry.tags)) return true;
  if (entry.memory_type === 'tool_failure') {
    return failureEntryBelongsToProject(audrey, entry, namespace, agent);
  }
  return memoryIdBelongsToProject(audrey, entry.memory_id, namespace, new Set(), agent);
}

interface ScopedCapsule {
  capsule: MemoryCapsule;
  evidenceIds: Set<string>;
  removedEntries: number;
}

export function scopeCapsuleToProject(
  audrey: Audrey,
  capsule: MemoryCapsule,
  namespace: string,
): ScopedCapsule {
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
  let removedEntries = 0;
  let usedChars = 0;

  for (const section of Object.keys(capsule.sections) as Array<keyof MemoryCapsule['sections']>) {
    for (const entry of capsule.sections[section]) {
      if (!entryBelongsToProject(audrey, entry, namespace)) {
        removedEntries += 1;
        continue;
      }
      sections[section].push(entry);
      evidenceIds.add(entry.memory_id);
      for (const id of entry.evidence ?? []) evidenceIds.add(id);
      usedChars += entry.content.length + (entry.recommended_action?.length ?? 0);
    }
  }

  return {
    capsule: {
      ...capsule,
      used_chars: usedChars,
      sections,
      evidence_ids: [...evidenceIds],
    },
    evidenceIds,
    removedEntries,
  };
}
