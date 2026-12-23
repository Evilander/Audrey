/**
 * Takes a deleted memory's text out of the event log.
 *
 * An event is the record that an action happened, so the row itself, its
 * outcome, hashes and receipt always stay. Only text goes, and how much
 * depends on what else the field holds:
 *   - the event a failure memory was learned from loses its error summary
 *     and any retained input or output;
 *   - elsewhere, a field that is nothing but an excerpt of the memory is
 *     emptied;
 *   - a field that holds the memory's text among other content keeps the
 *     rest, with REMOVED_TEXT where the passage was.
 */

import Database from './sqlite.js';
import { commandFromFailureRecord } from './shell-command.js';
import { safeJsonParse } from './utils.js';

export const REMOVED_TEXT = '[REMOVED]';

// Below this, a shared run of characters is a common phrase, not a quotation.
const EXCERPT_CHARS = 16;
// A whole memory is matched from a shorter length: "PIN 2096" is one. Below
// EXCERPT_CHARS it also has to stand as whole words.
const MEMORY_CHARS = 8;
const EVENT_PAGE = 5000;
const RETAINED_TEXT_KEYS = ['output_summary', 'redacted_input', 'redacted_output'];
// Ids, hashes, paths and fixed words Audrey writes itself. Other code joins
// on them, and reading them as text would be most of the work of a purge.
const IDENTIFIER_KEYS = new Set([
  'absolute_path',
  'audrey_guard_action_key',
  'autopilot_host',
  'autopilot_raw_action_hash',
  'autopilot_tool_use_id',
  'candidate_id',
  'evidence_ids',
  'failure_memory_id',
  'guard_phase',
  'host',
  'memory_id',
  'memory_ids',
  'preflight_decision',
  'preflight_event_id',
  'preflight_evidence_ids',
  'receipt_id',
  'reflex_ids',
  'relative_path',
]);

export interface DeletedMemory {
  id: string;
  content: string;
  /** Episodes only: names the receipt a failure memory was learned from. */
  context?: string | null;
  causal_trigger?: string | null;
  causal_consequence?: string | null;
  /**
   * Consolidated text also restates episodes that were not deleted, so an
   * event is cleared for quoting all of it, never for matching a part.
   */
  derived?: boolean;
}

interface Passage {
  memoryId: string;
  text: string;
}

interface EventTextRow {
  position: number;
  receipt_id: string | null;
  action_key: string | null;
  error_summary: string | null;
  metadata: string | null;
}

interface PlainText {
  body: string;
  suffix: string;
}

/**
 * The same text reaches an event and a memory through different truncation,
 * whitespace and redaction passes. Compare what those passes agree on.
 */
function plainText(value: string): PlainText {
  // Most fields hold one short line with nothing to normalise.
  if (!/\s\s|[\n\r\t\f\v…[]|^\s|\s$/.test(value)) return { body: value, suffix: '' };
  const text = value
    .replace(/\[REDACTED:([a-z_]+)(?::[^\]]*)?\]/g, '[REDACTED:$1]')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = text.match(/(?:…|(?:\s*\[REDACTED:[a-z_]+\])*\.\.\.\[truncated\])$/);
  return cut
    ? { body: text.slice(0, cut.index).trimEnd(), suffix: cut[0] }
    : { body: text, suffix: '' };
}

/** Pieces of a memory that can turn up in an event without the rest of it. */
function partsOf(memory: DeletedMemory): string[] {
  const parts = [memory.causal_trigger, memory.causal_consequence];
  const error = memory.content.indexOf('. Error: ');
  if (memory.content.startsWith('Tool failure: ') && error !== -1) {
    parts.push(memory.content.slice(error + '. Error: '.length));
    parts.push(commandFromFailureRecord(memory.content));
  }
  return parts.flatMap(part => (part ? [plainText(part).body] : [])).filter(Boolean);
}

/** Where a passage starts, or -1. "test run" is not in "latest runner". */
function findPassage(text: string, passage: string, from = 0): number {
  const joins = (a: string, b: string) => /^[\p{L}\p{N}_]{2}$/u.test(a + b);
  for (let at = text.indexOf(passage, from); at !== -1; at = text.indexOf(passage, at + 1)) {
    if (passage.length >= EXCERPT_CHARS) return at;
    const end = at + passage.length;
    const partOfWord =
      joins(text.charAt(at - 1), passage.charAt(0)) ||
      joins(passage.charAt(passage.length - 1), text.charAt(end));
    if (!partOfWord) return at;
  }
  return -1;
}

function removePassage(text: string, passage: string): string {
  let left = '';
  let from = 0;
  for (let at = findPassage(text, passage); at !== -1; at = findPassage(text, passage, from)) {
    left += text.slice(from, at) + REMOVED_TEXT;
    from = at + passage.length;
  }
  return left + text.slice(from);
}

/** Whether stored text holds a passage that plainText() has normalised. */
export function holdsPassage(text: string, passage: string): boolean {
  return findPassage(plainText(text).body, passage) !== -1;
}

/** Whether other text repeats a memory, or a whole piece of one. */
export function quotesMemory(text: string, memory: DeletedMemory): boolean {
  const { body } = plainText(text);
  const whole = plainText(memory.content).body;
  return (
    (whole.length >= MEMORY_CHARS && findPassage(body, whole) !== -1) ||
    partsOf(memory).some(part => part.length >= EXCERPT_CHARS && body.includes(part))
  );
}

/**
 * Whether other text repeats an excerpt of a memory that none of the kept
 * texts holds. What they say too is not the memory's alone, such as the words
 * every failure record starts with.
 */
export function repeatsExcerpt(text: string, memory: DeletedMemory, kept: string[]): boolean {
  const { body } = plainText(text);
  const others = kept.map(other => plainText(other).body);
  const excerpts = new Set<string>();
  for (const piece of [plainText(memory.content).body, ...partsOf(memory)]) {
    for (let i = 0; i + EXCERPT_CHARS <= piece.length; i++) {
      excerpts.add(piece.slice(i, i + EXCERPT_CHARS));
    }
  }
  for (let i = 0; i + EXCERPT_CHARS <= body.length; i++) {
    const run = body.slice(i, i + EXCERPT_CHARS);
    if (excerpts.has(run) && !others.some(other => other.includes(run))) return true;
  }
  return false;
}

class DeletedText {
  private readonly passages: Passage[] = [];
  private readonly excerpts = new Map<string, Passage[]>();
  private readonly shortErrors = new Map<string, string>();
  private readonly receipts = new Map<string, string>();
  private readonly memoryIds: Set<string>;

  constructor(
    db: Database,
    memories: DeletedMemory[],
    private readonly statedElsewhere: (text: string) => boolean,
  ) {
    this.memoryIds = new Set(memories.map(memory => memory.id));
    const actionsFor = db.prepare(
      'SELECT action_key FROM memory_events WHERE receipt_id = ? AND action_key IS NOT NULL',
    );
    for (const memory of memories) {
      const receipt = safeJsonParse<Record<string, unknown> | null>(
        memory.context,
        null,
      )?.autopilotReceiptId;
      const whole = plainText(memory.content).body;
      const parts = memory.derived ? [] : partsOf(memory);
      if (whole.length >= MEMORY_CHARS) {
        this.passages.push({ memoryId: memory.id, text: whole });
      }
      for (const text of parts) {
        if (text.length >= EXCERPT_CHARS) this.passages.push({ memoryId: memory.id, text });
      }
      if (typeof receipt === 'string' && receipt) {
        this.receipts.set(receipt, memory.id);
        // "Killed" says nothing on its own. It is this memory's text only
        // where the same action failed the same way.
        for (const { action_key: action } of actionsFor.all(receipt) as { action_key: string }[]) {
          for (const text of parts) {
            if (text.length < EXCERPT_CHARS) this.shortErrors.set(`${action}\n${text}`, memory.id);
          }
        }
      }
      if (memory.derived) continue;
      for (const text of [whole, ...parts]) this.indexExcerpts({ memoryId: memory.id, text });
    }
    this.passages.sort((a, b) => a.text.length - b.text.length);
  }

  private indexExcerpts(passage: Passage): void {
    for (let i = 0; i + EXCERPT_CHARS <= passage.text.length; i++) {
      const start = passage.text.slice(i, i + EXCERPT_CHARS);
      const found = this.excerpts.get(start);
      if (!found) this.excerpts.set(start, [passage]);
      else if (found.at(-1) !== passage) found.push(passage);
    }
  }

  /** The memory this event was the source of, if it is one being deleted. */
  sourceOf(row: EventTextRow, metadata: Record<string, unknown>): string | undefined {
    const linked = metadata.failure_memory_id;
    if (typeof linked === 'string' && this.memoryIds.has(linked)) return linked;
    return row.receipt_id ? this.receipts.get(row.receipt_id) : undefined;
  }

  /** The memory a whole field was copied from, if it holds nothing else. */
  private excerptOf(body: string, action: string | null, captured: boolean): string | undefined {
    const short = action ? this.shortErrors.get(`${action}\n${body}`) : undefined;
    if (short) return short;
    // One word in a caller's metadata is as likely an id or a path that the
    // memory also mentions. In captured output it is what the tool printed.
    if (!captured && !body.includes(' ')) return undefined;
    const source = this.excerpts
      .get(body.slice(0, EXCERPT_CHARS))
      ?.find(passage => passage.text.includes(body));
    return source && !this.statedElsewhere(body) ? source.memoryId : undefined;
  }

  /**
   * Returns what is left of the text, or the text unchanged. `captured` marks
   * a field that holds tool input, output or errors.
   */
  remove(value: string, action: string | null, captured: boolean, matched: Set<string>): string {
    const { body, suffix } = plainText(value);
    const excerptOf = this.excerptOf(body, action, captured);
    if (excerptOf) {
      matched.add(excerptOf);
      return REMOVED_TEXT;
    }

    let left = body;
    for (const passage of this.passages) {
      if (passage.text.length > left.length) break;
      if (findPassage(left, passage.text) === -1 || this.statedElsewhere(passage.text)) continue;
      matched.add(passage.memoryId);
      left = removePassage(left, passage.text);
    }
    // A truncated field can end partway through the passage.
    if (suffix) {
      const end = left.slice(-EXCERPT_CHARS);
      for (const passage of this.excerpts.get(end) ?? []) {
        const quoted = passage.text.slice(0, passage.text.indexOf(end) + EXCERPT_CHARS);
        if (!left.endsWith(quoted) || this.statedElsewhere(quoted)) continue;
        matched.add(passage.memoryId);
        left = left.slice(0, -quoted.length) + REMOVED_TEXT;
        break;
      }
    }
    return left === body ? value : left + suffix;
  }
}

function removeFromJson(
  node: unknown,
  remove: (value: string, captured: boolean) => string,
  captured = false,
): unknown {
  if (typeof node === 'string') return remove(node, captured);
  if (Array.isArray(node)) return node.map(item => removeFromJson(item, remove, captured));
  if (node && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node).map(([key, item]) => [
        key,
        !captured && IDENTIFIER_KEYS.has(key)
          ? item
          : removeFromJson(item, remove, captured || RETAINED_TEXT_KEYS.includes(key)),
      ]),
    );
  }
  return node;
}

/**
 * Clears the text of deleted memories from memory_events in one pass and
 * returns how many events changed for each memory. Call it before the memory
 * rows are deleted. Each page commits on its own unless the caller already
 * holds a transaction, so a long pass does not keep Guard hooks waiting.
 *
 * errorsOnly limits the pass to error summaries, the one field Guard and the
 * session packets show again. That is enough for a memory that is hidden but
 * still stored; a purge also clears the metadata nothing shows but an export
 * would carry.
 *
 * statedElsewhere tells which passages a memory that is staying also states.
 * Those are left, except in the event a deleted memory was learned from.
 */
export function clearEventText(
  db: Database,
  memories: DeletedMemory[],
  {
    errorsOnly = false,
    statedElsewhere = () => false,
  }: { errorsOnly?: boolean; statedElsewhere?: (text: string) => boolean } = {},
): Map<string, number> {
  const cleared = new Map<string, number>();
  if (memories.length === 0) return cleared;
  const deleted = new DeletedText(db, memories, statedElsewhere);
  const page = db.prepare(`
    SELECT rowid AS position, receipt_id, action_key, error_summary, metadata FROM memory_events
    WHERE rowid > ? AND (error_summary IS NOT NULL ${errorsOnly ? '' : 'OR metadata IS NOT NULL'})
    ORDER BY rowid LIMIT ${EVENT_PAGE}
  `);
  const update = db.prepare(
    'UPDATE memory_events SET error_summary = ?, metadata = ? WHERE rowid = ?',
  );

  const clearPage = db.transaction((after: number): number | undefined => {
    const rows = page.all(after) as EventTextRow[];
    for (const row of rows) {
      const matched = new Set<string>();
      const remove = (value: string, captured: boolean) =>
        deleted.remove(value, row.action_key, captured, matched);
      const parsed = safeJsonParse<unknown>(row.metadata, null);
      const metadata =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};

      const source = deleted.sourceOf(row, metadata);
      let error = row.error_summary;
      if (error) {
        const left = remove(error, true);
        error = source || left === REMOVED_TEXT ? null : left;
        if (source) matched.add(source);
      }

      let kept = row.metadata;
      if (!errorsOnly && row.metadata) {
        if (source && RETAINED_TEXT_KEYS.some(key => key in metadata)) {
          for (const key of RETAINED_TEXT_KEYS) delete metadata[key];
          matched.add(source);
        }
        if (parsed === null) kept = remove(row.metadata, true);
        else {
          const left = removeFromJson(parsed, remove);
          if (matched.size > 0) kept = JSON.stringify(left);
        }
      }

      if (matched.size === 0) continue;
      update.run(error, kept, row.position);
      for (const id of matched) cleared.set(id, (cleared.get(id) ?? 0) + 1);
    }
    return rows.length < EVENT_PAGE ? undefined : rows.at(-1)!.position;
  });
  for (let after: number | undefined = 0; after !== undefined;) {
    after = clearPage.immediate(after);
  }
  return cleared;
}
