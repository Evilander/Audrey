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
 *   - a field that holds the memory, or a whole sentence of it, among other
 *     content keeps the rest, with REMOVED_TEXT where the passage was.
 *
 * Nothing is kept because another memory says it too. That memory still has
 * its own text, and its copy in the log would be missed when it goes.
 */

import Database from './sqlite.js';
import { commandFromFailureRecord } from './shell-command.js';
import { safeJsonParse } from './utils.js';

export const REMOVED_TEXT = '[REMOVED]';

// Stands in for REMOVED_TEXT while text is compared, so that a memory about
// something "removed" does not match the marker itself.
const GAP = '\uE000';
// Below this, a shared run of characters is a common phrase, not a quotation.
// A whole memory is matched at any length, as whole words when it is shorter.
const EXCERPT_CHARS = 16;
// The shortest field that can be a detail: "2096" is one, "ok" is not.
const DETAIL_CHARS = 4;
// The least of a passage that is recognised where a field was cut off in it.
const CUT_OFF_CHARS = 8;
const EVENT_PAGE = 5000;
const RETAINED_TEXT_KEYS = ['output_summary', 'redacted_input', 'redacted_output'];
// Ids, hashes and fixed words Audrey writes itself. Other code joins on them,
// and reading them as text would be most of the work of a purge.
const IDENTIFIER_KEYS = new Set([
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
]);
// Paths other code reads. A memory that mentions one is not quoted by it.
const PATH_KEYS = new Set(['absolute_path', 'relative_path']);

export interface DeletedMemory {
  id: string;
  content: string;
  /** Episodes only: names the receipt a failure memory was learned from. */
  context?: string | null;
  causal_trigger?: string | null;
  causal_consequence?: string | null;
  /** Consolidated memories only: when the memory applies. */
  conditions?: string | null;
  /**
   * Set for a consolidated memory that goes because an episode did. It also
   * restates episodes that stay, so an event is cleared for quoting all of it,
   * never for matching a part.
   */
  wholeOnly?: boolean;
}

interface Passage {
  memoryId: string;
  text: string;
}

interface PlainText {
  body: string;
  suffix: string;
}

/**
 * The same text reaches an event and a memory through different truncation,
 * whitespace, JSON escaping and redaction passes. Compare what those passes
 * agree on.
 */
function plainText(value: string): PlainText {
  // Most fields hold one short line with nothing to normalise.
  if (!/\s\s|[\n\r\t\f\v…[\\]|^\s|\s$/.test(value)) return { body: value, suffix: '' };
  const text = value
    .replace(/\[REDACTED:([a-z_]+)(?::[^\]]*)?\]/g, '[REDACTED:$1]')
    .replaceAll(REMOVED_TEXT, GAP)
    .replace(/\\+[nrt]/g, ' ')
    .replace(/\\+(")?/g, (_, quote: string | undefined) => quote ?? '\\')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = text.match(/\\?(?:…|(?:\s*\[REDACTED:[a-z_]+\])*\.\.\.\[truncated\])$/);
  return cut
    ? { body: text.slice(0, cut.index).trimEnd(), suffix: cut[0].replace(/^\\/, '') }
    : { body: text, suffix: '' };
}

/** Lower case, one character for each, so a position means the same in both. */
function fold(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return Array.from(text, char => {
    const folded = char.toLowerCase();
    return folded.length === char.length ? folded : char;
  }).join('');
}

const comparable = (text: string | null | undefined): string =>
  text ? fold(plainText(text).body) : '';

const withoutEndMark = (text: string): string => text.replace(/[.!?;:,\s]+$/, '');

const hasWords = (text: string): boolean => /[\p{L}\p{N}]/u.test(text);

const joins = (a: string, b: string): boolean => /^[\p{L}\p{N}_]{2}$/u.test(a + b);

/** Where a passage starts, or -1. "test run" is not in "latest runner". */
function findPassage(text: string, passage: string, from = 0): number {
  for (let at = text.indexOf(passage, from); at !== -1; at = text.indexOf(passage, at + 1)) {
    if (passage.length >= EXCERPT_CHARS) return at;
    const partOfWord =
      joins(text.charAt(at - 1), passage.charAt(0)) ||
      joins(passage.charAt(passage.length - 1), text.charAt(at + passage.length));
    if (!partOfWord) return at;
  }
  return -1;
}

/** A memory's text in the form it is compared in. */
export class MemoryText {
  readonly whole: string;
  /** The whole without the full stop that a quotation often leaves out. */
  readonly bare: string;
  /** Pieces that can turn up elsewhere without the rest, of any length. */
  readonly parts: string[];
  /**
   * The parts, sentences and lines that are this memory's own words: a long
   * one, or a short one with a number or code in it. "Killed" is anyone's.
   */
  readonly quotable: string[];
  /** Holds failure records, whose words are mostly not this memory's own. */
  readonly recorded: boolean;
  /** Everything the memory says, for looking up another memory's text in. */
  private readonly all: string;
  private excerpts?: Set<string>;
  private details?: Set<string>;

  constructor(readonly memory: DeletedMemory) {
    const { content, causal_trigger, causal_consequence, conditions } = memory;
    this.whole = comparable(content);
    this.bare = withoutEndMark(this.whole);
    this.recorded = content.includes('Tool failure: ');
    const pieces = [causal_trigger, causal_consequence];
    const error = content.indexOf('. Error: ');
    if (content.startsWith('Tool failure: ') && error !== -1) {
      pieces.push(content.slice(error + '. Error: '.length), commandFromFailureRecord(content));
    }
    this.parts = pieces.map(comparable).filter(hasWords);
    const sentences = this.recorded ? [] : content.split(/(?<=[.!?;])\s+|[\r\n]+/);
    this.quotable = [
      ...this.parts,
      ...sentences.map(sentence => withoutEndMark(comparable(sentence))),
    ].filter(
      piece =>
        piece !== this.bare && (piece.length >= EXCERPT_CHARS || detailsOf(piece).length > 0),
    );
    this.all = [content, causal_trigger, causal_consequence, conditions]
      .map(comparable)
      .filter(Boolean)
      .join('\n');
  }

  /** Whether another memory holds this one or a quotable piece of it. */
  quotedBy(other: MemoryText): boolean {
    return [this.bare, ...this.quotable].some(
      piece => hasWords(piece) && findPassage(other.all, piece) !== -1,
    );
  }

  /** Whether another memory holds the whole of this one, as more than a common phrase. */
  copiedBy(other: MemoryText): boolean {
    return this.bare.length >= EXCERPT_CHARS && other.all.includes(this.bare);
  }

  /**
   * Whether another memory was written from this one, or this one from it, and
   * may still say some of it. Meant for memories already known to be related,
   * so any doubt counts: a memory of one word that turns up inside another word,
   * or a number or code that both hold.
   */
  repeatedBy(other: MemoryText): boolean {
    return (
      [this.bare, ...this.parts.map(withoutEndMark)].some(piece => other.says(piece)) ||
      this.says(other.bare) ||
      this.sharesDetail(other.all) ||
      this.sharesExcerpt(other.all)
    );
  }

  private says(piece: string): boolean {
    return hasWords(piece) && this.all.includes(piece);
  }

  private sharesDetail(text: string): boolean {
    this.details ??= new Set(detailsOf(this.all));
    return detailsOf(text).some(detail => this.details!.has(detail));
  }

  private sharesExcerpt(text: string): boolean {
    this.excerpts ??= new Set(excerptsOf(this.all));
    for (const run of excerptsOf(text)) if (this.excerpts.has(run)) return true;
    return false;
  }
}

/**
 * Words that carry a detail: a badge number, a date, a code such as "ab-7".
 * A name that happens to end in a digit, such as python3 or utf8, is not one.
 */
function detailsOf(text: string): string[] {
  const words = text.match(/[^\s"'`,;:()[\]{}<>]+/g) ?? [];
  return words
    .map(word => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(word => word.length >= DETAIL_CHARS && /\p{N}/u.test(word))
    .filter(word => !/^\p{L}+\p{N}{1,2}$/u.test(word));
}

function* excerptsOf(text: string): Generator<string> {
  for (let i = 0; i + EXCERPT_CHARS <= text.length; i++) yield text.slice(i, i + EXCERPT_CHARS);
}

/** How much of the end of `passage` the text starts with, in characters. */
function continuation(text: string, passage: string): number {
  for (let size = Math.min(text.length, passage.length - 1); size > 0; size--) {
    if (passage.endsWith(text.slice(0, size)) && !joins(text.charAt(size - 1), text.charAt(size))) {
      return size;
    }
  }
  return 0;
}

/** How much of the start of `passage` the text ends with, in characters. */
function lead(text: string, passage: string): number {
  for (let size = Math.min(text.length, passage.length - 1); size > 0; size--) {
    const at = text.length - size;
    if (passage.startsWith(text.slice(at)) && !joins(text.charAt(at - 1), text.charAt(at))) {
      return size;
    }
  }
  return 0;
}

// Letters or a digit that say something: not the "a" or "of" that any two
// sentences share.
const tells = (text: string): boolean => /\p{N}|\p{L}{3}/u.test(text);

class DeletedText {
  /** Longest first, so that no passage is broken up by a shorter one inside it. */
  private readonly passages: Passage[] = [];
  /** Passages that a field may also hold a part of. */
  private readonly partial: Passage[] = [];
  private readonly notes: Passage[] = [];
  private readonly wholes: Passage[] = [];
  private readonly heads = new Map<string, Passage[]>();
  private readonly excerpts = new Map<string, Passage[]>();
  private readonly shortErrors = new Map<string, string>();
  private readonly receipts = new Map<string, string>();
  private readonly directories = new Map<string, string | undefined>();
  private readonly memoryIds: Set<string>;

  constructor(db: Database, memories: DeletedMemory[]) {
    this.memoryIds = new Set(memories.map(memory => memory.id));
    const actionsFor = db.prepare(
      'SELECT action_key FROM memory_events WHERE receipt_id = ? AND action_key IS NOT NULL',
    );
    for (const memory of memories) {
      const { whole, bare, parts, quotable, recorded } = new MemoryText(memory);
      const passage = (text: string): Passage => ({ memoryId: memory.id, text });
      this.passages.push(...[...new Set([whole, bare])].filter(hasWords).map(passage));
      if (bare.length >= EXCERPT_CHARS) this.wholes.push(passage(bare));
      if (memory.wholeOnly) continue;

      this.passages.push(...quotable.map(passage));
      this.partial.push(...[whole, ...quotable].filter(hasWords).map(passage));
      if (!recorded) this.notes.push(passage(whole));
      for (const text of [whole, ...parts]) this.indexExcerpts(passage(text));

      const receipt = safeJsonParse<Record<string, unknown> | null>(
        memory.context,
        null,
      )?.autopilotReceiptId;
      if (typeof receipt !== 'string' || !receipt) continue;
      this.receipts.set(receipt, memory.id);
      // "Killed" says nothing on its own. It is this memory's text only
      // where the same action failed the same way.
      for (const { action_key: action } of actionsFor.all(receipt) as { action_key: string }[]) {
        for (const text of parts) {
          if (text.length < EXCERPT_CHARS) this.shortErrors.set(`${action}\n${text}`, memory.id);
        }
      }
    }
    for (const list of [this.passages, this.partial]) {
      list.sort((a, b) => b.text.length - a.text.length);
    }
    for (const passage of this.partial) {
      if (passage.text.length < CUT_OFF_CHARS) continue;
      const head = passage.text.slice(0, CUT_OFF_CHARS);
      const found = this.heads.get(head);
      if (found) found.push(passage);
      else this.heads.set(head, [passage]);
    }
  }

  private indexExcerpts(passage: Passage): void {
    for (const start of excerptsOf(passage.text)) {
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
    // A tool that prints only "2096" repeats the note that says so. A word
    // without a digit, such as "done", is as likely the tool's own.
    if (body.length < EXCERPT_CHARS) {
      return captured && body.length >= DETAIL_CHARS && /\p{N}/u.test(body)
        ? this.notes.find(note => findPassage(note.text, body) !== -1)?.memoryId
        : undefined;
    }
    // One word in a caller's metadata is as likely an id or a path that the
    // memory also mentions. In captured output it is what the tool printed.
    if (!captured && !body.includes(' ')) return undefined;
    return this.excerpts
      .get(body.slice(0, EXCERPT_CHARS))
      ?.find(passage => passage.text.includes(body))?.memoryId;
  }

  /** Where a truncated field breaks off partway through a passage. */
  private cutOff(text: string): { at: number; memoryId: string } | undefined {
    let first: { at: number; memoryId: string } | undefined;
    for (const [head, passages] of this.heads) {
      for (
        let at = text.indexOf(head);
        at !== -1 && (!first || at < first.at);
        at = text.indexOf(head, at + 1)
      ) {
        const end = text.slice(at);
        // Any text can end in the word a memory starts with.
        const short =
          !/[\p{N} ]/u.test(end.trimEnd()) || joins(text.charAt(at - 1), head.charAt(0));
        if (end.length < EXCERPT_CHARS && short) continue;
        const passage = passages.find(({ text: whole }) => whole.startsWith(end));
        if (passage) first = { at, memoryId: passage.memoryId };
      }
    }
    return first;
  }

  /**
   * The parts of a field between its gaps that are to be kept. When a memory
   * inside this one was deleted first, the log is left with what came before
   * and after it, and neither matches as a passage any more.
   */
  private keptAround(text: string, matched: Set<string>): Array<[number, number]> {
    const kept: Array<[number, number]> = [];
    const segments = text.split(GAP);
    let start = 0;
    for (const [index, segment] of segments.entries()) {
      let from = 0;
      let to = segment.length;
      for (const { memoryId, text: passage } of this.partial) {
        const left = segment.slice(from, to);
        if (!tells(left)) break;
        if (passage.includes(left)) {
          to = from;
          matched.add(memoryId);
          break;
        }
        const after = index > 0 ? continuation(left, passage) : 0;
        if (tells(left.slice(0, after))) {
          from += after;
          matched.add(memoryId);
        }
        const before = index < segments.length - 1 ? lead(segment.slice(from, to), passage) : 0;
        if (tells(segment.slice(to - before, to))) {
          to -= before;
          matched.add(memoryId);
        }
      }
      kept.push([start + from, start + to]);
      start += segment.length + GAP.length;
    }
    return kept;
  }

  /**
   * Returns what is left of the text, or the text unchanged. `captured` marks
   * a field that holds tool input, output or errors.
   */
  remove(value: string, action: string | null, captured: boolean, matched: Set<string>): string {
    const { body, suffix } = plainText(value);
    let left = body;
    let folded = fold(body);
    const excerptOf = this.excerptOf(folded, action, captured);
    if (excerptOf) {
      matched.add(excerptOf);
      return REMOVED_TEXT;
    }

    const cut = (from: number, to: number, memoryId: string): void => {
      left = left.slice(0, from) + GAP + left.slice(to);
      folded = folded.slice(0, from) + GAP + folded.slice(to);
      matched.add(memoryId);
    };
    for (const { memoryId, text } of this.passages) {
      if (text.length > folded.length) continue;
      for (let at = findPassage(folded, text); at !== -1; at = findPassage(folded, text, at + 1)) {
        cut(at, at + text.length, memoryId);
      }
    }
    const end = suffix ? this.cutOff(folded) : undefined;
    if (end) cut(end.at, folded.length, end.memoryId);
    if (folded.includes(GAP)) {
      left = this.keptAround(folded, matched)
        .map(([from, to]) => left.slice(from, to))
        .join(GAP);
    }
    if (left === body) return value;
    left = left.replace(/\uE000(?:[^\p{L}\p{N}\uE000]*\uE000)+/gu, GAP);
    return hasWords(left) ? left.replaceAll(GAP, REMOVED_TEXT) + suffix : REMOVED_TEXT;
  }

  /**
   * Returns the path, or REMOVED_TEXT when it holds a whole memory. Only its
   * whole text counts: a memory that mentions a path does not own it. Code
   * that reads a directory takes one that is not absolute as no project.
   */
  removeFromPath(path: string, matched: Set<string>): string {
    if (!this.directories.has(path)) {
      const body = comparable(path);
      const holds = this.wholes.find(({ text }) => body.includes(text));
      this.directories.set(path, holds?.memoryId);
    }
    const memoryId = this.directories.get(path);
    if (memoryId === undefined) return path;
    matched.add(memoryId);
    return REMOVED_TEXT;
  }
}

interface TextRemover {
  text(value: string, captured: boolean): string;
  path(value: string): string;
}

function removeFromJson(node: unknown, remove: TextRemover, captured = false): unknown {
  if (typeof node === 'string') return remove.text(node, captured);
  if (Array.isArray(node)) return node.map(item => removeFromJson(item, remove, captured));
  if (node && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node).map(([key, item]) => {
        if (!captured && IDENTIFIER_KEYS.has(key)) return [key, item];
        if (!captured && PATH_KEYS.has(key) && typeof item === 'string') {
          return [key, remove.path(item)];
        }
        return [key, removeFromJson(item, remove, captured || RETAINED_TEXT_KEYS.includes(key))];
      }),
    );
  }
  return node;
}

interface EventTextColumns {
  error_summary: string | null;
  metadata: string | null;
  cwd: string | null;
  file_fingerprints: string | null;
}

interface EventTextRow extends EventTextColumns {
  id: string;
  receipt_id: string | null;
  action_key: string | null;
}

const EVENT_COLUMNS = 'id, receipt_id, action_key, error_summary, metadata, cwd, file_fingerprints';

/**
 * Finds the events that hold text of deleted memories, and clears them.
 *
 * Reading the whole log takes over a second in a large store, and every Guard
 * hook needs the writer lock. So find() is meant to run before the lock is
 * taken. Called again under it, it reads only what was logged since. clear()
 * reads each event anew, so nothing written in between is lost.
 *
 * errorsOnly limits both to error summaries, the one field Guard and the
 * session packets show again. That is enough for a memory that is hidden but
 * still stored; a purge also clears what nothing shows but an export would
 * carry.
 */
export class EventTextSearch {
  /** Ids of the events that are still to be cleared, oldest first. */
  found: string[] = [];
  /** How many events were changed for each memory. */
  readonly cleared = new Map<string, number>();
  private readonly deleted: DeletedText;
  private last = { position: 0, id: '' };

  constructor(
    private readonly db: Database,
    private readonly memories: DeletedMemory[],
    private readonly errorsOnly = false,
  ) {
    this.deleted = new DeletedText(db, memories);
  }

  covers(memory: DeletedMemory): boolean {
    return this.memories.some(({ id, content }) => id === memory.id && content === memory.content);
  }

  find(): void {
    if (this.memories.length === 0) return;
    const { position, id } = this.last;
    const seen = this.db.prepare('SELECT id FROM memory_events WHERE rowid = ?').get(position);
    // Row numbers change when the file is compacted. Then nothing counts as read.
    if (id && (seen as { id: string } | undefined)?.id !== id) {
      this.last = { position: 0, id: '' };
      this.found = [];
    }
    const page = this.db.prepare(`
      SELECT rowid AS position, ${EVENT_COLUMNS} FROM memory_events
      WHERE rowid > ? ${this.errorsOnly ? 'AND error_summary IS NOT NULL' : ''}
      ORDER BY rowid LIMIT ${EVENT_PAGE}
    `);
    for (let rows; !rows || rows.length === EVENT_PAGE;) {
      rows = page.all(this.last.position) as Array<EventTextRow & { position: number }>;
      for (const row of rows) if (this.without(row)) this.found.push(row.id);
      const end = rows.at(-1);
      if (end) this.last = { position: end.position, id: end.id };
    }
  }

  /** Clears up to `limit` of the events found. Call it in a transaction. */
  clear(limit = this.found.length): void {
    const read = this.db.prepare(`SELECT ${EVENT_COLUMNS} FROM memory_events WHERE id = ?`);
    const update = this.db.prepare(
      `UPDATE memory_events SET error_summary = ?, metadata = ?, cwd = ?, file_fingerprints = ?
       WHERE id = ?`,
    );
    for (const id of this.found.slice(0, limit)) {
      const row = read.get(id) as EventTextRow | undefined;
      const left = row && this.without(row);
      if (!left) continue;
      const { error_summary, metadata, cwd, file_fingerprints } = left.columns;
      update.run(error_summary, metadata, cwd, file_fingerprints, id);
      for (const memoryId of left.matched) {
        this.cleared.set(memoryId, (this.cleared.get(memoryId) ?? 0) + 1);
      }
    }
    this.found = this.found.slice(limit);
  }

  /** An event's columns without the deleted text, or undefined if it has none. */
  private without(
    row: EventTextRow,
  ): { columns: EventTextColumns; matched: Set<string> } | undefined {
    const matched = new Set<string>();
    const remove: TextRemover = {
      text: (value, captured) => this.deleted.remove(value, row.action_key, captured, matched),
      path: value => this.deleted.removeFromPath(value, matched),
    };
    const parsed = safeJsonParse<unknown>(row.metadata, null);
    const metadata =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};

    const source = this.deleted.sourceOf(row, metadata);
    const columns: EventTextColumns = {
      error_summary: row.error_summary,
      metadata: row.metadata,
      cwd: row.cwd,
      file_fingerprints: row.file_fingerprints,
    };
    if (row.error_summary) {
      const left = remove.text(row.error_summary, true);
      columns.error_summary = source || left === REMOVED_TEXT ? null : left;
      if (source) matched.add(source);
    }
    if (this.errorsOnly) return matched.size > 0 ? { columns, matched } : undefined;

    if (row.cwd) columns.cwd = remove.path(row.cwd);
    const files = safeJsonParse<unknown>(row.file_fingerprints, null);
    if (Array.isArray(files)) {
      const left = (files as unknown[]).map(file =>
        typeof file === 'string' ? remove.path(file) : file,
      );
      if (matched.size > 0) columns.file_fingerprints = JSON.stringify(left);
    }
    if (row.metadata) {
      if (source && RETAINED_TEXT_KEYS.some(key => key in metadata)) {
        for (const key of RETAINED_TEXT_KEYS) delete metadata[key];
        matched.add(source);
      }
      if (parsed === null) columns.metadata = remove.text(row.metadata, true);
      else {
        const left = removeFromJson(parsed, remove);
        if (matched.size > 0) columns.metadata = JSON.stringify(left);
      }
    }
    return matched.size > 0 ? { columns, matched } : undefined;
  }
}
