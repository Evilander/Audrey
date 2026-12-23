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
 *   - a field that holds the memory among other content keeps the rest, with
 *     REMOVED_TEXT where the memory, a sentence, line or clause of it, or a
 *     number or code from it was.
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
// The shortest word that can be a detail: "2096" is one, "209" is not.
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
// A caller can use the same keys for text of its own. Only what looks like one
// of Audrey's values is passed over: a ULID, a hash, an id with a known prefix
// or a plain word.
const IDENTIFIER =
  /^(?:[0-9A-Z]{26}|[0-9a-f]{64}|(?:toolu|call|exec|reflex)[_-][\w-]+|failure:\w+:[\dTZ:.-]+|[a-z]+(?:[_-][a-z]+)*)$/;
// Paths other code reads. A memory that mentions one is not quoted by it.
const PATH_KEYS = new Set(['absolute_path', 'relative_path']);
// "Bash", "src" or "guard_phase" names a tool, a directory or a field, whoever
// also wrote it down. Other code looks events up by such names.
const PLAIN_NAME = /^[\p{L}_-]+$/u;

export interface DeletedMemory {
  id: string;
  content: string;
  /** Episodes only: names the receipt a failure memory was learned from. */
  context?: string | null;
  tags?: string | null;
  affect?: string | null;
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
  /** A number or code on its own. Looked for only where asked. */
  isDetail?: boolean;
}

interface PlainText {
  body: string;
  /** The body in the form it is compared in, with every character at the same place. */
  folded: string;
  suffix: string;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};

function decodeEntity(entity: string, name: string): string {
  if (!name.startsWith('#')) return ENTITIES[name.toLowerCase()] ?? entity;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
}

function decodePercent(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    return run;
  }
}

/** The text without what only a terminal reads, such as the colours in grep output. */
const withoutTerminalCodes = (text: string): string =>
  text
    .split('\u001b')
    .map((piece, i) =>
      i === 0 ? piece : piece.replace(/^(?:\[[0-?]*[ -/]*[@-~]|\][^\p{Cc}]*\p{Cc}?|\\)/u, ''),
    )
    .join('');

/** One spelling for characters that look or read the same. */
function plainCharacters(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201B\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u201F]/g, '"')
    .normalize('NFKC')
    .replace(/[\p{Pd}\u2212]/gu, '-')
    .replace(/\u00DF/g, 'ss')
    .replace(/\u1E9E/g, 'SS');
}

/** Lower case, one character for each, so a position means the same in both. */
function fold(text: string): string {
  return text
    .replace(/\u0130/g, 'I')
    .toLowerCase()
    .replace(/\u0131/g, 'i')
    .replace(/\u03C2/g, '\u03C3');
}

/**
 * The same text reaches an event and a memory through different truncation,
 * whitespace, escaping and redaction passes. Compare what those passes agree
 * on.
 */
function plainText(value: string): PlainText {
  // Most fields hold one short line with nothing to normalise.
  if (!/\s\s|[^ -~]|[[\\%&]|^\s|\s$/.test(value)) {
    return { body: value, folded: value.toLowerCase(), suffix: '' };
  }
  let text = value
    .replace(/\[REDACTED:([a-z_]+)(?::[^\]]*)?\]/g, '[REDACTED:$1]')
    .replaceAll(REMOVED_TEXT, GAP);
  if (text.includes('\\')) {
    // The look behind keeps a long row of backslashes from being tried from each.
    text = text
      .replace(/(?<!\\)\\+u([\da-f]{4})/gi, (_, code: string) =>
        String.fromCharCode(parseInt(code, 16)),
      )
      .replace(/(?<!\\)\\+[nrt]/g, ' ')
      .replace(/\\+(")?/g, (_, quote: string | undefined) => quote ?? '\\');
  }
  if (text.includes('%')) text = text.replace(/(?:%[\da-f]{2})+/gi, decodePercent);
  if (text.includes('&')) text = text.replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, decodeEntity);
  if (text.includes('\u001b')) text = withoutTerminalCodes(text);
  const isAscii = !/[\u0080-\uffff]/.test(text);
  if (!isAscii) text = text.replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  text = text.replace(/\s+/g, ' ').trim();
  const cut = /(?:…|\[truncated\])$/.test(text.slice(-11))
    ? text.match(/\\?(?:…|(?:\s*\[REDACTED:[a-z_]+\])*\.\.\.\[truncated\])$/)
    : null;
  const suffix = cut ? cut[0].replace(/^\\/, '') : '';
  const body = cut ? text.slice(0, cut.index).trimEnd() : text;
  if (isAscii) return { body, folded: body.toLowerCase(), suffix };
  const plain = plainCharacters(body);
  return { body: plain, folded: fold(plain), suffix };
}

const comparable = (text: string | null | undefined): string =>
  text ? plainText(text).folded : '';

const withoutEndMark = (text: string): string =>
  text.replace(/(?<![.!?;:,\s\u3001\u3002])[.!?;:,\s\u3001\u3002]+$/, '');

const hasWords = (text: string): boolean => /[\p{L}\p{N}]/u.test(text);

/** Whether a text can be looked for among other content. "..." or "=>" is in anything. */
const isDistinct = (text: string): boolean =>
  hasWords(text) || (text.length >= DETAIL_CHARS && new Set(text).size > 1);

// Scripts written without spaces, where a word can start at any character.
const UNSPACED =
  '\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}';
const HAS_UNSPACED = new RegExp(`[${UNSPACED}]`, 'u');

const joins = (a: string, b: string): boolean =>
  /^[\p{L}\p{N}_]{2}$/u.test(a + b) && !HAS_UNSPACED.test(a + b);

/** Whether what stands between two places is not a part of longer words. */
const isWhole = (text: string, from: number, to: number): boolean =>
  !joins(text.charAt(from - 1), text.charAt(from)) && !joins(text.charAt(to - 1), text.charAt(to));

/** Where a passage starts, or -1. "test run" is not in "latest runner". */
function findPassage(text: string, passage: string, from = 0): number {
  if (!passage) return -1;
  for (let at = text.indexOf(passage, from); at !== -1; at = text.indexOf(passage, at + 1)) {
    if (passage.length >= EXCERPT_CHARS || isWhole(text, at, at + passage.length)) return at;
  }
  return -1;
}

const WORDS = new RegExp(`[^\\s"'\`,;:()[\\]{}<>=|${UNSPACED}]+`, 'gu');
const ADDRESS = /^(?!git@)[^@]+@[^@]+\.\p{L}{2,}$/u;
// Names of formats, platforms and tools, which are nobody's own words. Any other
// word with a digit may be a password, so a name missing here is cleared.
const PUBLIC_NAME =
  /^(?:a11y|amd64|arm64|arm-?v[78]|base-?(?:32|58|64)|cp-?125\d|es-?20[12]\d|h26[45]|i18n|ipv[46]|iso-?(?:8601|8859-\d+)|l10n|log4j|neo4j|oauth2|pip3|python[23]|sha-?(?:1|224|256|384|512)|sqlite3|utf-?(?:8|16|32)|win(?:32|64)|x86[-_]64)$/;
const DATE_OR_VERSION = /^(?:\d{4}-\d\d(?:-\d\d)?(?:t\d\d)?|(?:[^@]+@)?v?\d+(?:\.\d+){1,2})$/;

const YEAR = /^(?:19\d\d|20[0-3]\d)$/;

/** Words that carry a detail: a badge number, a date, an address, a code such as "ab-7". */
function detailsOf(text: string): string[] {
  return (text.match(WORDS) ?? [])
    .map(word => word.match(/[\p{L}\p{N}](?:.*[\p{L}\p{N}])?/u)?.[0] ?? '')
    .filter(
      word =>
        ADDRESS.test(word) ||
        (word.length >= DETAIL_CHARS && /\p{N}/u.test(word) && !PUBLIC_NAME.test(word)),
    );
}

/** A line without the marks that make it a list item, a heading or a quotation. */
const withoutMarkup = (line: string): string =>
  line
    .replace(/^(?:[\s>#*+•-]+|\d+[.)]\s+|\[[ xX]\]\s+)+/, '')
    .replace(/(?<![\p{L}\p{N}])[*_`~]+|[*_`~]+(?![\p{L}\p{N}])/gu, '');

const SENTENCE_END = /(?<=[.!?;])\s+|(?<=[\u3002\uFF61\uFF01\uFF1F\uFF1B])/;
const CLAUSE_END = /(?<=[.!?;:,])\s+|(?<=[\u3001\u3002\uFF01\uFF0C\uFF1A\uFF1B\uFF1F\uFF61])/;
const EXIT_STATUS = /^exit (?:code|status):? \d+\s*/i;

/**
 * Whether a piece of a memory is that memory's own words: a long one, or a
 * short one with a number or code in it. "Killed" is anyone's.
 */
const isOwn = (piece: string): boolean =>
  piece.length >= EXCERPT_CHARS || detailsOf(piece).some(detail => detail !== piece);

const ownPieces = (pieces: string[]): string[] => [
  ...new Set(pieces.map(piece => withoutEndMark(comparable(piece))).filter(isOwn)),
];

const wordsOf = (text: string): string => text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** A memory's text in the form it is compared in. */
export class MemoryText {
  readonly whole: string;
  /** The whole without the full stop that a quotation often leaves out. */
  readonly bare: string;
  /** Holds failure records, whose words are mostly not this memory's own. */
  readonly recorded: boolean;
  /** Everything the memory says, for looking up another memory's text in. */
  readonly all: string;
  private ownParts?: string[];
  private ownSentences?: string[];
  private words?: string;

  constructor(readonly memory: DeletedMemory) {
    const { content, causal_trigger, causal_consequence, conditions } = memory;
    this.whole = comparable(content);
    this.bare = withoutEndMark(this.whole);
    this.recorded = content.includes('Tool failure: ');
    this.all = [this.whole, ...[causal_trigger, causal_consequence, conditions].map(comparable)]
      .filter(Boolean)
      .join('\n');
  }

  /** Pieces that can turn up elsewhere without the rest, of any length. */
  parts(): string[] {
    if (this.ownParts) return this.ownParts;
    const { content, causal_trigger, causal_consequence } = this.memory;
    const pieces = [causal_trigger, causal_consequence];
    const start = content.indexOf('. Error: ');
    if (content.startsWith('Tool failure: ') && start !== -1) {
      const error = content.slice(start + '. Error: '.length);
      pieces.push(error, error.replace(EXIT_STATUS, ''), commandFromFailureRecord(content));
    }
    return (this.ownParts = [...new Set(pieces.map(comparable))].filter(hasWords));
  }

  /** The sentences and lines of a note, as they are and without their list marks. */
  sentences(): string[] {
    return (this.ownSentences ??= this.split(SENTENCE_END));
  }

  /** What stands between the commas and colons of a note as well. */
  clauses(): string[] {
    return this.split(CLAUSE_END);
  }

  private split(end: RegExp): string[] {
    if (this.recorded) return [];
    const lines = this.memory.content.split(/[\r\n]+/);
    return ownPieces([...lines, ...lines.map(withoutMarkup)].flatMap(line => line.split(end)));
  }

  /** Everything stored with the memory, for finding out whether it holds another. */
  stored(): string {
    const { context, tags, affect } = this.memory;
    return [this.all, ...[context, tags, affect].map(comparable)].filter(Boolean).join('\n');
  }

  /** Numbers, codes and addresses. Those of a failure record are in its error and command. */
  details(): string[] {
    const isFailure = this.recorded && this.parts().length > 0;
    return [...new Set((isFailure ? this.parts() : [this.all]).flatMap(detailsOf))];
  }

  /**
   * Whether this memory and another say the same in the same words: one of them
   * holds the other, or a whole sentence of it.
   */
  states(other: MemoryText): boolean {
    return this.holds(other) || other.holds(this);
  }

  private holds(other: MemoryText): boolean {
    return [other.bare, ...other.sentences()].some(piece => findPassage(this.all, piece) !== -1);
  }

  /** Whether another memory is this one again, or holds all of it, punctuation aside. */
  copiedBy(other: MemoryText): boolean {
    this.words ??= wordsOf(this.whole);
    other.words ??= wordsOf(other.whole);
    if (!this.words) return this.bare === other.bare;
    if (this.words === other.words) return true;
    return this.words.length >= EXCERPT_CHARS && wordsOf(other.all).includes(this.words);
  }

  /**
   * Whether another memory may say some of what this one says. Meant for
   * memories known to be related, so any doubt counts: a word that turns up
   * inside another, a number or code that both hold, or a run of words.
   */
  resembles(other: MemoryText): boolean {
    if ([this.bare, ...this.parts()].some(piece => piece && other.all.includes(piece))) return true;
    if (other.bare && this.all.includes(other.bare)) return true;
    const details = new Set(this.details());
    if (detailsOf(other.all).some(detail => details.has(detail))) return true;
    const runs = new Set(excerptsOf(this.all));
    for (const run of excerptsOf(other.all)) if (runs.has(run)) return true;
    return false;
  }
}

function* excerptsOf(text: string): Generator<string> {
  for (let i = 0; i + EXCERPT_CHARS <= text.length; i++) yield text.slice(i, i + EXCERPT_CHARS);
}

const longestFirst = (passages: Passage[]): Passage[] =>
  [...passages].sort((a, b) => b.text.length - a.text.length);

/**
 * Whether a number or code is all that stands here. Ordinary output is full of
 * dates and versions, and a plain number inside one is not the memory's.
 */
function isWholeDetail(text: string, from: number, to: number): boolean {
  const [before, after] = [text.charAt(from - 1), text.charAt(to)];
  if (before !== '_' && joins(before, text.charAt(from))) return false;
  if (after !== '_' && joins(text.charAt(to - 1), after)) return false;
  if (!/^\d+$/.test(text.slice(from, to))) return true;
  return !(
    /(?:\d\.|(?<!\d)\d\d-)$/.test(text.slice(Math.max(0, from - 4), from)) ||
    /^(?:\.\d|-\d\d(?!\d))/.test(text.slice(to, to + 4))
  );
}

interface Span {
  from: number;
  to: number;
}

interface Match extends Span {
  memoryId: string;
}

const RUN_CHARS = 4;
const RUN_MASK = (1 << (5 * RUN_CHARS)) - 1;

/**
 * Remembers which runs of four characters some texts hold. An event log has
 * hundreds of thousands of fields, and this says no for most places in them
 * without making a string.
 */
class RunFilter {
  private readonly seen = new Uint8Array(RUN_MASK + 1);

  private hash(text: string, at: number): number {
    let hash = 0;
    for (let i = at; i < at + RUN_CHARS; i++) hash = (hash << 5) ^ text.charCodeAt(i);
    return hash & RUN_MASK;
  }

  addStart(text: string): void {
    this.seen[this.hash(text, 0)] = 1;
  }

  addAll(text: string): void {
    for (let at = 0; at + RUN_CHARS <= text.length; at++) this.seen[this.hash(text, at)] = 1;
  }

  passes(text: string, at: number): boolean {
    return this.seen[this.hash(text, at)] === 1;
  }

  /** Whether one of the texts added can hold this one. */
  passesAll(text: string): boolean {
    for (let at = 0; at + RUN_CHARS <= text.length; at++) if (!this.passes(text, at)) return false;
    return true;
  }
}

/**
 * Finds any of many passages in one walk over a text. A long note has thousands
 * of them, and a bulk purge more.
 */
class PassageIndex {
  private readonly starts = new RunFilter();
  private readonly heads = new Map<string, Passage[]>();
  private readonly headSizes = new Set<number>();
  private readonly short: Passage[] = [];

  constructor(passages: Passage[]) {
    const seen = new Set<string>();
    for (const passage of longestFirst(passages)) {
      const { text, isDetail = false } = passage;
      if (seen.has(`${isDetail} ${text}`)) continue;
      seen.add(`${isDetail} ${text}`);
      if (text.length < RUN_CHARS) {
        this.short.push(passage);
        continue;
      }
      // Lines of a log or a list can share a short start.
      const head = text.slice(0, text.length < EXCERPT_CHARS ? CUT_OFF_CHARS : EXCERPT_CHARS);
      this.starts.addStart(text);
      this.headSizes.add(head.length);
      const found = this.heads.get(head);
      if (found) found.push(passage);
      else this.heads.set(head, [passage]);
    }
  }

  /** Every place that holds a passage. */
  find(text: string, withDetails: boolean): Match[] {
    const matches: Match[] = [];
    if (this.heads.size > 0) {
      for (let from = 0; from + RUN_CHARS <= text.length; from++) {
        if (this.starts.passes(text, from)) this.matchAt(text, from, withDetails, matches);
      }
    }
    for (const { text: passage, memoryId } of this.short) {
      for (
        let at = findPassage(text, passage);
        at !== -1;
        at = findPassage(text, passage, at + 1)
      ) {
        matches.push({ from: at, to: at + passage.length, memoryId });
      }
    }
    return matches;
  }

  private matchAt(text: string, from: number, withDetails: boolean, matches: Match[]): void {
    for (const size of this.headSizes) {
      const match = this.heads.get(text.slice(from, from + size))?.find(passage => {
        const to = from + passage.text.length;
        if (!text.startsWith(passage.text, from)) return false;
        if (passage.isDetail) return withDetails && isWholeDetail(text, from, to);
        return passage.text.length >= EXCERPT_CHARS || isWhole(text, from, to);
      });
      if (match) matches.push({ from, to: from + match.text.length, memoryId: match.memoryId });
    }
  }
}

/** Finds out what other memories still hold of the deleted ones. */
export class HolderSearch {
  private readonly quotations: PassageIndex;
  private readonly similarities: PassageIndex;

  constructor(deleted: MemoryText[]) {
    const quotations: Passage[] = [];
    const similarities: Passage[] = [];
    for (const text of deleted) {
      const passage = (piece: string): Passage => ({ memoryId: text.memory.id, text: piece });
      const parts = text.parts().map(withoutEndMark).filter(isOwn);
      quotations.push(
        ...[text.bare, ...parts, ...text.sentences()].filter(isDistinct).map(passage),
      );
      // Half the store may have the year or a version in common.
      const details = text
        .details()
        .filter(detail => !YEAR.test(detail) && !DATE_OR_VERSION.test(detail));
      similarities.push(
        ...text.clauses().map(passage),
        ...details.map(detail => ({ ...passage(detail), isDetail: true })),
      );
    }
    this.quotations = new PassageIndex(quotations);
    this.similarities = new PassageIndex(similarities);
  }

  /**
   * 'quoted' if a memory holds one of the deleted ones or a whole sentence of
   * one, 'similar' if it only has a clause, a number or a code in common.
   */
  heldBy(other: MemoryText): 'quoted' | 'similar' | undefined {
    const stored = other.stored();
    if (this.quotations.find(stored, false).length > 0) return 'quoted';
    return this.similarities.find(stored, true).length > 0 ? 'similar' : undefined;
  }
}

// Letters or a digit that say something: not the "a" or "of" that any two
// sentences share.
const tells = (text: string): boolean => /\p{N}|\p{L}{3}/u.test(text);

/** Whether the end of a cut-off text is a quotation. Any text can end in the word a memory starts with. */
const isCutOff = (end: string): boolean =>
  end.length >= EXCERPT_CHARS || (end.length >= CUT_OFF_CHARS && /[\p{N} ]/u.test(end.trimEnd()));

/** Finds a passage that a text breaks off in, by the start of it. */
class PassageStarts {
  private readonly byHead = new Map<string, Passage[]>();
  private readonly runs = new RunFilter();
  private readonly longest: number;

  constructor(passages: Passage[]) {
    const sorted = longestFirst(passages);
    this.longest = sorted[0]?.text.length ?? 0;
    for (const passage of sorted) {
      const { text } = passage;
      if (text.length >= RUN_CHARS) this.runs.addStart(text);
      for (let size = 1; size <= Math.min(CUT_OFF_CHARS, text.length); size++) {
        const head = text.slice(0, size);
        const found = this.byHead.get(head);
        if (!found) this.byHead.set(head, [passage]);
        // A shorter end of a text is all head, so one passage will do.
        else if (size === CUT_OFF_CHARS) found.push(passage);
      }
    }
  }

  /** The longest end of the text that a passage starts with. */
  atEndOf(text: string): Match | undefined {
    for (let from = Math.max(0, text.length - this.longest); from < text.length; from++) {
      if (from + RUN_CHARS <= text.length && !this.runs.passes(text, from)) continue;
      const passages = this.byHead.get(text.slice(from, from + CUT_OFF_CHARS));
      if (!passages || joins(text.charAt(from - 1), text.charAt(from))) continue;
      const end = text.slice(from);
      if (!tells(end)) return undefined;
      const passage = passages.find(({ text: whole }) => whole.startsWith(end));
      if (passage) return { from, to: text.length, memoryId: passage.memoryId };
    }
    return undefined;
  }
}

const reversed = (text: string): string => text.split('').reverse().join('');

// What tools print for themselves, a bare number or a name with its version. An
// unrelated event that says so does not give a forgotten note away, and may have
// no other reason.
function isCommon(text: string): boolean {
  if (!/\p{L}/u.test(text) || /\bexit (?:code|status):? \d+$/.test(text)) return true;
  const details = text.length < EXCERPT_CHARS ? detailsOf(text) : [];
  return details.length > 0 && details.every(detail => DATE_OR_VERSION.test(detail));
}

class DeletedText {
  private readonly passages: PassageIndex;
  /** Passages that a field may also hold a part of, read from either end. */
  private readonly starts: PassageStarts;
  private readonly ends: PassageStarts;
  /** What a field may be an excerpt of. */
  private readonly texts: Passage[] = [];
  private readonly runs = new RunFilter();
  private readonly excerpts = new Map<string, Passage[]>();
  private readonly notes: Passage[] = [];
  /** Whole memories, by their text. */
  private readonly wholes = new Map<string, string>();
  private readonly shortErrors = new Map<string, string>();
  private readonly receipts = new Map<string, string>();
  private readonly directories = new Map<string, string | undefined>();
  private readonly names = new Map<string, string | null>();
  private readonly memoryIds: Set<string>;

  /**
   * `isHidden` is set when the memories are hidden and stay stored. Then a
   * number or a line that any tool may print stays in the events of other actions.
   */
  constructor(
    db: Database,
    memories: DeletedMemory[],
    private readonly isHidden: boolean,
  ) {
    this.memoryIds = new Set(memories.map(memory => memory.id));
    const sourceEvents = db.prepare(
      'SELECT action_key, error_summary FROM memory_events WHERE receipt_id = ?',
    );
    const passages: Passage[] = [];
    const partial: Passage[] = [];
    for (const memory of memories) {
      const text = new MemoryText(memory);
      const { whole, bare, recorded } = text;
      const parts = text.parts();
      const passage = (piece: string): Passage => ({ memoryId: memory.id, text: piece });
      for (const form of [whole, bare]) {
        if (!form.replaceAll(GAP, '').trim()) continue;
        this.wholes.set(form, memory.id);
        if (isDistinct(form)) passages.push(passage(form));
      }
      if (memory.wholeOnly) continue;

      const lines: string[] = [];
      const receipt = safeJsonParse<Record<string, unknown> | null>(
        memory.context,
        null,
      )?.autopilotReceiptId;
      if (typeof receipt === 'string' && receipt) {
        this.receipts.set(receipt, memory.id);
        for (const row of sourceEvents.all(receipt) as SourceEvent[]) {
          // The record has the error on one line.
          if (!isHidden) lines.push(...ownPieces(row.error_summary?.split(/[\r\n]+/) ?? []));
          // "Killed" says nothing on its own. It is this memory's text only
          // where the same action failed the same way.
          if (!row.action_key) continue;
          for (const part of parts) {
            if (part.length < EXCERPT_CHARS) {
              this.shortErrors.set(`${row.action_key}\n${part}`, memory.id);
            }
          }
        }
      }

      const pieces = [...parts.filter(isOwn), ...text.sentences(), ...text.clauses(), ...lines]
        .filter(piece => !isHidden || !isCommon(piece))
        .map(passage);
      passages.push(...pieces);
      partial.push(...[passage(whole)].filter(({ text: form }) => hasWords(form)), ...pieces);
      for (const detail of isHidden && recorded ? [] : text.details()) {
        if (isHidden && (isCommon(detail) || /[\\/]/.test(detail))) continue;
        passages.push({ ...passage(detail), isDetail: true });
      }
      for (const form of [whole, ...parts]) this.indexExcerpts(passage(form));
      if (!recorded) this.notes.push(passage(whole));
    }
    this.passages = new PassageIndex(passages);
    this.starts = new PassageStarts(partial);
    this.ends = new PassageStarts(
      partial.map(({ memoryId, text }) => ({ memoryId, text: reversed(text) })),
    );
  }

  private indexExcerpts(passage: Passage): void {
    this.texts.push(passage);
    this.runs.addAll(passage.text);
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

  private holding(excerpt: string): string | undefined {
    if (!this.runs.passesAll(excerpt)) return undefined;
    const from =
      excerpt.length < EXCERPT_CHARS
        ? this.texts
        : (this.excerpts.get(excerpt.slice(0, EXCERPT_CHARS)) ?? []);
    return from.find(({ text }) => text.includes(excerpt))?.memoryId;
  }

  /** The memory a whole field was copied from, if it holds nothing else. */
  private excerptOf(body: string, action: string | null, captured: boolean): string | undefined {
    const whole = this.wholes.get(body);
    if (whole) return whole;
    const short = action ? this.shortErrors.get(`${action}\n${body}`) : undefined;
    if (short) return short;
    if (this.isHidden && isCommon(body)) return undefined;
    // A tool that prints only "2096" repeats the note that says so. A word
    // without a digit, such as "done", is as likely the tool's own.
    if (body.length < EXCERPT_CHARS) {
      if (!captured || body.length < DETAIL_CHARS || !/\p{N}/u.test(body)) return undefined;
      if (!this.runs.passesAll(body)) return undefined;
      return this.notes.find(note => findPassage(note.text, body) !== -1)?.memoryId;
    }
    // One word in a caller's metadata is as likely an id or a path that the
    // memory also mentions. In captured output it is what the tool printed.
    return captured || body.includes(' ') ? this.holding(body) : undefined;
  }

  /**
   * The parts of a field to keep, given where text is already missing: at its
   * gaps, and at its end if it was cut off there. What stands next to such a
   * place can be the rest of a passage that is no longer whole. A memory inside
   * this one may have been deleted first, or a code taken out of the middle.
   */
  private keptAround(text: string, cutOff: boolean, matched: Set<string>): Span[] {
    const segments = text.split(GAP);
    let start = 0;
    const spans = segments.map((segment, index) => {
      let [from, to] = [0, segment.length];
      const all = segments.length > 1 && tells(segment) ? this.holding(segment) : undefined;
      if (all) {
        matched.add(all);
        to = 0;
      }
      if (index > 0 && from < to) {
        const end = this.ends.atEndOf(reversed(segment));
        if (end) {
          matched.add(end.memoryId);
          from = end.to - end.from;
        }
      }
      if (from < to) {
        const left = segment.slice(from);
        const isEnd = index === segments.length - 1;
        const lead = isEnd && !cutOff ? undefined : this.starts.atEndOf(left);
        if (lead && (!isEnd || isCutOff(left.slice(lead.from)))) {
          matched.add(lead.memoryId);
          to = from + lead.from;
        }
      }
      const kept = { from: start + from, to: start + to };
      start += segment.length + GAP.length;
      return kept;
    });
    const end = { from: text.length, to: text.length };
    return cutOff && spans.at(-1)!.to < end.to ? [...spans, end] : spans;
  }

  /**
   * Returns what is left of the text, or the text unchanged. `captured` marks
   * a field that holds tool input, output or errors.
   */
  remove(value: string, action: string | null, captured: boolean, matched: Set<string>): string {
    const { body, folded, suffix } = plainText(value);
    const excerptOf = this.excerptOf(folded, action, captured);
    if (excerptOf) {
      matched.add(excerptOf);
      return REMOVED_TEXT;
    }
    // One word in a caller's metadata may be an id that the memory mentions.
    const matches = this.passages.find(folded, captured || folded.includes(' '));
    if (matches.length === 0 && !suffix && !folded.includes(GAP)) return value;

    for (const { memoryId } of matches) matched.add(memoryId);
    const kept = between(matches, folded.length);
    const around = this.keptAround(cutOut(folded, kept), suffix !== '', matched);
    // Punctuation between two gaps, or a gap and a cut-off end, says nothing.
    let left = cutOut(cutOut(body, kept), around);
    left = left.replace(/\uE000(?:[^\p{L}\p{N}\uE000]*\uE000)+/gu, GAP);
    if (suffix) left = left.replace(/\uE000[^\p{L}\p{N}\uE000]+$/u, GAP);
    if (left === body) return value;
    return hasWords(left) ? left.replaceAll(GAP, REMOVED_TEXT) + suffix : REMOVED_TEXT;
  }

  /**
   * Returns the path, or REMOVED_TEXT when it holds a whole memory. Only its
   * whole text counts: a memory that mentions a path does not own it. Code
   * that reads a directory takes one that is not absolute as no project.
   */
  removeFromPath(path: string, matched: Set<string>): string {
    if (!this.directories.has(path)) this.directories.set(path, this.heldByPath(comparable(path)));
    const memoryId = this.directories.get(path);
    if (memoryId === undefined) return path;
    matched.add(memoryId);
    return REMOVED_TEXT;
  }

  private heldByPath(path: string): string | undefined {
    for (const [text, memoryId] of this.wholes) {
      if (text.length >= EXCERPT_CHARS ? path.includes(text) : isPartOfPath(path, text)) {
        return memoryId;
      }
    }
    return undefined;
  }

  /** Whether the name of a tool or a session is a whole memory. */
  removesName(name: string, matched: Set<string>): boolean {
    let memoryId = this.names.get(name);
    if (memoryId === undefined) {
      memoryId = (PLAIN_NAME.test(name) ? undefined : this.wholes.get(comparable(name))) ?? null;
      this.names.set(name, memoryId);
    }
    if (memoryId === null) return false;
    matched.add(memoryId);
    return true;
  }
}

/** Whether a short memory is one or more whole names in a path, other than a plain word. */
function isPartOfPath(path: string, text: string): boolean {
  if (PLAIN_NAME.test(text) || !hasWords(text)) return false;
  for (let from = path.indexOf(text); from !== -1; from = path.indexOf(text, from + 1)) {
    const to = from + text.length;
    const starts = from === 0 || /[\\/]/.test(path.charAt(from - 1) + text.charAt(0));
    // A file fingerprint has the size and time after the path.
    if (starts && (to === path.length || /[\\/|]/.test(text.at(-1)! + path.charAt(to))))
      return true;
  }
  return false;
}

/** What is left of a text of `length` characters between the matches, in order. */
function between(matches: Match[], length: number): Span[] {
  const kept: Span[] = [];
  let from = 0;
  for (const match of [...matches].sort((a, b) => a.from - b.from)) {
    if (match.from > from || kept.length === 0) kept.push({ from, to: match.from });
    from = Math.max(from, match.to);
  }
  return [...kept, { from, to: length }];
}

const cutOut = (text: string, kept: Span[]): string =>
  kept.map(({ from, to }) => text.slice(from, to)).join(GAP);

interface TextRemover {
  text(value: string, captured: boolean): string;
  path(value: string): string;
  isFieldName(key: string): boolean;
}

const isIdentifier = (value: unknown): boolean =>
  typeof value === 'string' && IDENTIFIER.test(value);

/** Returns the same node if nothing in it was removed. */
function removeFromJson(node: unknown, remove: TextRemover, captured = false): unknown {
  if (typeof node === 'string') return remove.text(node, captured);
  if (typeof node === 'number') {
    const text = String(node);
    // Audrey's own counts are short, and a caller's too.
    if (!captured && text.length < DETAIL_CHARS) return node;
    const left = remove.text(text, captured);
    return left === text ? node : left;
  }
  if (Array.isArray(node)) {
    const left = node.map(item => removeFromJson(item, remove, captured));
    return left.some((item, i) => item !== node[i]) ? left : node;
  }
  if (!node || typeof node !== 'object') return node;
  let changed = false;
  const entries = Object.entries(node as Record<string, unknown>);
  for (const entry of entries) {
    const [key, item] = entry;
    if (captured || !remove.isFieldName(key)) {
      entry[0] = remove.text(key, captured);
      entry[1] = removeFromJson(item, remove, captured);
    } else if (IDENTIFIER_KEYS.has(key)) {
      const isOurs = Array.isArray(item) ? item.every(isIdentifier) : isIdentifier(item);
      if (!isOurs) entry[1] = removeFromJson(item, remove);
    } else if (PATH_KEYS.has(key) && typeof item === 'string') {
      entry[1] = remove.path(item);
    } else {
      entry[1] = removeFromJson(item, remove, RETAINED_TEXT_KEYS.includes(key));
    }
    changed ||= entry[0] !== key || entry[1] !== item;
  }
  return changed ? Object.fromEntries(entries) : node;
}

interface SourceEvent {
  action_key: string | null;
  error_summary: string | null;
}

interface EventTextColumns {
  session_id: string | null;
  tool_name: string | null;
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

const TEXT_COLUMNS = 'session_id, tool_name, error_summary, metadata, cwd, file_fingerprints';
const EVENT_COLUMNS = `id, receipt_id, action_key, ${TEXT_COLUMNS}`;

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
  // Every event has the same few dozen, so each is looked at once.
  private readonly fieldNames = new Map<string, boolean>();
  private last = { position: 0, id: '' };

  constructor(
    private readonly db: Database,
    private readonly memories: DeletedMemory[],
    private readonly errorsOnly = false,
  ) {
    this.deleted = new DeletedText(db, memories, errorsOnly);
  }

  covers(memory: DeletedMemory): boolean {
    return this.memories.some(({ id, content }) => id === memory.id && content === memory.content);
  }

  find(): void {
    const pages = this.pages();
    while (!pages.next().done);
  }

  /** The same, one page of the log at a time, for a caller that has others to serve. */
  *pages(): Generator<void> {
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
      yield;
    }
  }

  /** Clears up to `limit` of the events found. Call it in a transaction. */
  clear(limit = this.found.length): void {
    const read = this.db.prepare(`SELECT ${EVENT_COLUMNS} FROM memory_events WHERE id = ?`);
    const update = this.db.prepare(
      `UPDATE memory_events SET (${TEXT_COLUMNS}) = (?, ?, ?, ?, ?, ?) WHERE id = ?`,
    );
    for (const id of this.found.slice(0, limit)) {
      const row = read.get(id) as EventTextRow | undefined;
      const left = row && this.without(row);
      if (!left) continue;
      const { session_id, tool_name, error_summary, metadata, cwd, file_fingerprints } =
        left.columns;
      update.run(session_id, tool_name, error_summary, metadata, cwd, file_fingerprints, id);
      for (const memoryId of left.matched) {
        this.cleared.set(memoryId, (this.cleared.get(memoryId) ?? 0) + 1);
      }
    }
    this.found = this.found.slice(limit);
  }

  private isFieldName(key: string): boolean {
    let isName = this.fieldNames.get(key);
    if (isName === undefined) {
      isName = PLAIN_NAME.test(key);
      this.fieldNames.set(key, isName);
    }
    return isName;
  }

  /** An event's columns without the deleted text, or undefined if it has none. */
  private without(
    row: EventTextRow,
  ): { columns: EventTextColumns; matched: Set<string> } | undefined {
    const matched = new Set<string>();
    const remove: TextRemover = {
      text: (value, captured) => this.deleted.remove(value, row.action_key, captured, matched),
      path: value => this.deleted.removeFromPath(value, matched),
      isFieldName: key => this.isFieldName(key),
    };
    const parsed = safeJsonParse<unknown>(row.metadata, null);
    const metadata =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};

    const source = this.deleted.sourceOf(row, metadata);
    const columns: EventTextColumns = {
      session_id: row.session_id,
      tool_name: row.tool_name,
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

    if (row.tool_name && this.deleted.removesName(row.tool_name, matched)) columns.tool_name = null;
    if (row.session_id && this.deleted.removesName(row.session_id, matched)) {
      columns.session_id = null;
    }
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
