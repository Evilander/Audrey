/**
 * Splits the command around the name of a program into words, as a shell would.
 * A text can be prose, JSON, code or a log, so there is no reading it from the
 * start: this finds the beginning of a command from a name in it.
 */

import {
  closesText,
  endOfBackticks,
  endOfLine,
  endOfParens,
  endOfQuote,
  isInsideQuote,
  lastQuote,
  opensQuote,
  quoteAt,
} from './quoted-text.js';

/** One word of a command or one item of a list. */
export interface Word {
  start: number;
  end: number;
  /** As it stands in the text, and without its quotes. */
  raw: string;
  plain: string;
}

/**
 * How the words of a command are written: as in a shell, as an array in code
 * (["mysql", "-uroot"], where a bare word is a variable), or as a YAML list
 * with one to a line.
 */
export type Syntax = 'shell' | 'array' | 'lines';

// Bounds on what is read around one name. A text can hold thousands of names.
const MAX_CHARS_BEFORE = 4000;
const MAX_WORDS_AFTER = 500;
// A word longer than this is read in parts. They end at multiples of it, so that
// every name before a long word reads the same parts.
const WORD_PART = 1024;

/** Whether the "&" at `at` joins two characters, as in a URL or 2>&1. */
function joins(text: string, at: number): boolean {
  const before = text.charAt(at - 1);
  const after = text.charAt(at + 1);
  if (before === '>' || after === '>') return true;
  return /[^\s&]/.test(before) && /[^\s&]/.test(after);
}

/** The mark between two letters of a word in prose: don't. */
function isApostrophe(text: string, at: number): boolean {
  return (
    text.charAt(at) === "'" &&
    /[a-z]/i.test(text.charAt(at - 1)) &&
    /[a-z]/i.test(text.charAt(at + 1))
  );
}

/** Where the command begins that holds the word at `word`, or -1 if that is too far back. */
function startOfCommand(text: string, word: number, opens: (at: number) => boolean): number {
  const floor = Math.max(0, word - MAX_CHARS_BEFORE);
  let i = word;
  while (i > floor) {
    const char = text.charAt(i - 1);
    if (char === '\n') {
      if (!/[\\\x60^]\r?$/.test(text.slice(Math.max(floor, i - 3), i - 1))) return i;
    } else if (char === ';' || char === '|' || char === '(' || char === '`') {
      return i;
    } else if (char === '&') {
      if (!joins(text, i - 1)) return i;
    } else if (char === ')') {
      const open = startOfParens(text, i, floor);
      if (open === -1) return i;
      i = open;
      continue;
    } else if (char === 'n' && /(?:^|[^\\])\\$/.test(text.slice(Math.max(floor, i - 3), i - 1))) {
      // A newline in JSON.
      return i;
    } else if (char === '"' || (char === "'" && !isApostrophe(text, i - 1))) {
      const at = startOfQuote(text, i - 1);
      const quote = text.slice(at, i);
      if (opens(at)) return i;
      const open = lastQuote(text, at, quote);
      if (open < floor) return -1;
      i = open;
      continue;
    }
    i--;
  }
  return i === 0 ? 0 : -1;
}

/** The index of the bracket that opens what ends before `end`, or -1. */
function startOfParens(text: string, end: number, floor: number): number {
  let depth = 0;
  for (let i = end - 1; i >= floor; i--) {
    const char = text.charAt(i);
    if (char === ')') depth++;
    else if (char === '(' && --depth === 0) return i;
  }
  return -1;
}

/** Where the backslashes begin that escape the quote at `at`. */
function startOfQuote(text: string, at: number): number {
  let start = at;
  while (start > at - 7 && text.charAt(start - 1) === '\\') start--;
  return (at - start) % 2 === 1 ? start : at;
}

/** A function of a place in the text that is worked out once for each place. */
function remember<T>(work: (at: number) => T): (at: number) => T {
  const known = new Map<number, T>();
  return at => {
    const old = known.get(at);
    if (old !== undefined) return old;
    const value = work(at);
    known.set(at, value);
    return value;
  };
}

/**
 * Reads the words of commands. What it finds out about a place in the text it
 * keeps, because every name before that place asks for the same.
 */
class WordReader {
  /** The first word at or after a place, or null where the command ends. */
  readonly next: Record<Syntax, (from: number) => Word | null> = {
    shell: remember(from => this.shell(from)),
    array: remember(from => this.array(from)),
    lines: remember(from => this.lines(from)),
  };

  private readonly opens = remember(at => opensQuote(this.text, at, quoteAt(this.text, at)));
  private readonly closes = remember(at => closesText(this.text, at, quoteAt(this.text, at)));
  /** Whether a quote with backslashes stands in one that has fewer. */
  private readonly isNested = remember(at => {
    const quote = quoteAt(this.text, at);
    const outer = '\\'.repeat((quote.length - 2) / 2) + quote.slice(-1);
    return isInsideQuote(this.text, at, outer);
  });
  private readonly endOnLine = remember(at => this.endOfQuote(at, 'line'));
  private readonly endOnLines = remember(at => this.endOfQuote(at, 'lines'));
  private readonly unclosed = new Map<string, { start: number; end: number }>();
  private readonly endOfBrackets = remember(at => endOfParens(this.text, at));

  constructor(readonly text: string) {}

  /**
   * Where the quote at `at` closes, or -1. What would close a later one closes
   * this too, so the rest is searched only once for one that is missing. That
   * is not so for a double quote, since a substitution in it has its own.
   */
  private endOfQuote(at: number, inside: 'line' | 'lines'): number {
    const { text } = this;
    const quote = quoteAt(text, at);
    const key = `${inside} ${quote}`;
    const open = this.unclosed.get(key);
    if (open && at >= open.start && at < open.end) return -1;
    const end = endOfQuote(text, at, quote, inside);
    if (end === -1 && quote !== '"') {
      this.unclosed.set(key, {
        start: at,
        end: inside === 'line' ? endOfLine(text, at) : text.length,
      });
    }
    return end;
  }

  startOfCommand(word: number): number {
    return startOfCommand(this.text, word, this.opens);
  }

  word(start: number, end: number): Word {
    const raw = this.text.slice(start, end);
    return { start, end, raw, plain: raw.replace(/\\{0,7}["'\x60]/g, '') };
  }

  private shell(from: number): Word | null {
    const { text } = this;
    const blank = /(?:[^\S\n]|[\\\x60^]\r?\n)*/y;
    blank.lastIndex = from;
    blank.exec(text);
    const start = blank.lastIndex;
    const char = text.charAt(start);
    if (char === '' || '\n;|)'.includes(char)) return null;
    if (char === '&' && !joins(text, start)) return null;
    if (char === '`' && endOfBackticks(text, start) === -1) return null;
    if (quoteAt(text, start) && this.closes(start)) return null;
    const end = this.endOfWord(start);
    return end > start ? this.word(start, end) : null;
  }

  private limitOf(start: number): number {
    return Math.min(this.text.length, (Math.floor(start / WORD_PART) + 2) * WORD_PART);
  }

  private endOfWord(start: number): number {
    const { text } = this;
    const limit = this.limitOf(start);
    let i = start;
    while (i < limit) {
      const char = text.charAt(i);
      const quote = quoteAt(text, i);
      if (quote && this.isQuote(i, quote, start)) {
        if (i > start && this.closes(i)) return i;
        i = this.endOfQuoted(start, i, quote);
      } else if (/\s/.test(char) || char === ';' || char === '|') {
        return i;
      } else if (char === '&' && !joins(text, i)) {
        return i;
      } else if (char === '\\') {
        if (/^\r?\n/.test(text.slice(i + 1, i + 3))) return i;
        i += 2;
      } else if (char === '$' && text.charAt(i + 1) === '(') {
        const end = this.endOfBrackets(i + 1);
        i = end === -1 ? endOfLine(text, i) : end;
      } else if (char === '`') {
        const end = endOfBackticks(text, i);
        if (end === -1) return i;
        i = end;
      } else {
        i++;
      }
    }
    return Math.min(i, text.length);
  }

  /** Whether the quote at `at` quotes at all. A shell takes \" as a character. */
  private isQuote(at: number, quote: string, word: number): boolean {
    if (this.text.charAt(word) === '-') return true;
    return quote.length === 1 ? !isApostrophe(this.text, at) : this.isNested(at);
  }

  /**
   * The index after the quoted part at `at`. One that begins an argument or a
   * value can go on over several lines, as a JSON body does. A quote after
   * anything else that closes nothing is a stray one in prose.
   */
  private endOfQuoted(word: number, at: number, quote: string): number {
    const { text } = this;
    const begins = at === word || text.charAt(word) === '-' || /[=:]/.test(text.charAt(at - 1));
    let end = this.endOnLine(at);
    if (end === -1 && begins) {
      end = this.endOnLines(at);
      if (end !== -1 && this.opens(end - quote.length)) end = -1;
    }
    return end === -1 ? at + quote.length : end;
  }

  private array(from: number): Word | null {
    const { text } = this;
    const gap = /[\s,]*(?:\[\s*)?/y;
    gap.lastIndex = from;
    const comma = gap.exec(text)?.[0].includes(',');
    const start = gap.lastIndex;
    const isFirst = /[[(]\s*$/.test(text.slice(Math.max(0, start - 20), start));
    if (start >= text.length || (!comma && !isFirst) || /[)\]}]/.test(text.charAt(start))) {
      return null;
    }
    return this.word(start, this.endOfItem(start));
  }

  /** Where one item of an array ends: at the comma or the bracket after it. */
  endOfItem(start: number): number {
    const { text } = this;
    const limit = this.limitOf(start);
    let i = start;
    while (i < limit && !/[,\]\n]/.test(text.charAt(i))) {
      const quote = quoteAt(text, i);
      let end = -1;
      if (quote) end = this.endOnLine(i);
      else if (text.charAt(i) === '`') end = text.indexOf('`', i + 1) + 1 || -1;
      else if (text.charAt(i) === '(') end = this.endOfBrackets(i);
      i = end === -1 ? i + Math.max(1, quote.length) : end;
    }
    while (i > start && /\s/.test(text.charAt(i - 1))) i--;
    return i;
  }

  private lines(from: number): Word | null {
    const { text } = this;
    const isLineStart = from === 0 || text.charAt(from - 1) === '\n';
    const start = isLineStart ? from : endOfLine(text, from) + 1;
    const line = text.slice(start, endOfLine(text, start)).trimEnd();
    const bullet = BULLET.exec(line)?.[0];
    return bullet ? this.word(start + bullet.length, start + line.length) : null;
  }
}

const BULLET = /^[^\S\n]*-[^\S\n]+(?=\S)/;

/** The words of one command, read as far as somebody asks. */
export class Command {
  readonly words: Word[] = [];
  private cursor = 0;

  constructor(
    private readonly reader: WordReader,
    readonly syntax: Syntax,
    /** Where to read on after `words`, or undefined at the end of the command. */
    private from: number | undefined,
    /** Whether the first word begins the command. */
    readonly hasStart: boolean,
  ) {}

  add(word: Word, from = word.end): void {
    this.words.push(word);
    this.from = from;
  }

  private more(): boolean {
    const word = this.from === undefined ? null : this.reader.next[this.syntax](this.from);
    if (word) this.add(word);
    else this.from = undefined;
    return word !== null;
  }

  /** Reads the words that end before `limit`. */
  readUntil(limit: number): void {
    while (this.from !== undefined) {
      const word = this.reader.next[this.syntax](this.from);
      if (!word || word.end > limit) return;
      this.add(word);
    }
  }

  /**
   * The index of the name from `start` to `end`, or -1 if it is no word of its
   * own here. Ask for names in the order in which they stand.
   */
  indexOf(start: number, end: number): number {
    while ((this.words.at(-1)?.end ?? 0) < end) if (!this.more()) return -1;
    while ((this.words[this.cursor]?.end ?? end) < end) this.cursor++;
    const word = this.words[this.cursor];
    if (!word || word.start > start) return -1;
    const { text } = this.reader;
    const isAlone =
      !/\s/.test(text.slice(word.start, start)) &&
      /^(?:\\*["'\x60])?$/.test(text.slice(end, word.end));
    return isAlone ? this.cursor : -1;
  }

  /** The words from `first` on, up to as many after the one at `at` as count for it. */
  wordsAround(first: number, at: number): Word[] {
    while (this.words.length <= at + MAX_WORDS_AFTER) if (!this.more()) break;
    return this.words.slice(first, at + MAX_WORDS_AFTER + 1);
  }
}

/** Finds the command around each name in a text, from the first name to the last. */
export class CommandFinder {
  private readonly reader: WordReader;
  private last: Command | undefined;

  constructor(private readonly text: string) {
    this.reader = new WordReader(text);
  }

  /** The command that holds the name from `start` to `end`, and its index there. */
  around(start: number, end: number): { command: Command; at: number } {
    const { text } = this;
    const quote = quoteAt(text, end) || (text.charAt(end) === '`' ? '`' : '');
    const syntax = this.syntaxAt(start, end, quote);
    // A quote between spaces ends a path or a command, and only a new look tells.
    const isLast = syntax === 'shell' && quote !== '' && /\s/.test(text.charAt(end + quote.length));
    if (this.last?.syntax === syntax && !isLast) {
      const at = this.last.indexOf(start, end);
      if (at !== -1) return { command: this.last, at };
    }
    this.last = this[syntax](start, end, quote);
    return { command: this.last, at: this.last.indexOf(start, end) };
  }

  private syntaxAt(start: number, end: number, quote: string): Syntax {
    const { text } = this;
    const before = text.slice(Math.max(0, start - 200), start);
    const after = text.slice(end + quote.length, end + quote.length + 100);
    const isItem = /(?:^|\n)[^\S\n]*-[^\S\n]+["']?$/.test(before);
    if (isItem && /^[^\S\n]*(?:\r?\n|$)/.test(after)) return 'lines';
    if (!/^\s*,/.test(after)) return 'shell';
    // An array that was made a string has no spaces: mysql,-uroot,-psecret.
    const isJoined = /^,\S/.test(after);
    const isInBrackets = before.lastIndexOf('[') > before.lastIndexOf(']');
    return quote || isJoined || isInBrackets ? 'array' : 'shell';
  }

  private shell(start: number, end: number, quote: string): Command {
    const { text, reader } = this;
    const from = reader.startOfCommand(start);
    const command = new Command(reader, 'shell', from === -1 ? start : from, from !== -1);
    command.readUntil(start);
    // The quote after the name closes a path with spaces, or the whole command.
    const isPath = quote !== '' && /\s/.test(text.charAt(end + quote.length));
    const next = isPath ? end + quote.length : end;
    command.add(reader.word(start, end), text.charAt(next) === ',' ? next + 1 : next);
    return command;
  }

  private array(start: number, end: number, quote: string): Command {
    const { text, reader } = this;
    const floor = Math.max(0, start - MAX_CHARS_BEFORE);
    const before = text.slice(floor, start);
    const bracket = Math.max(before.lastIndexOf('['), before.lastIndexOf('('));
    if (bracket !== -1) {
      const command = new Command(reader, 'array', floor + bracket + 1, true);
      if (command.indexOf(start, end) !== -1) return command;
    }
    // There is no bracket, or it belongs to an item before the name.
    const command = new Command(reader, 'array', undefined, bracket === -1);
    command.add(reader.word(start, end), end + quote.length);
    return command;
  }

  private lines(start: number): Command {
    const { text, reader } = this;
    let line = text.lastIndexOf('\n', start - 1) + 1;
    for (let count = 0; line > 0 && count < 50; count++) {
      const previous = text.lastIndexOf('\n', line - 2) + 1;
      if (!BULLET.test(text.slice(previous, line))) break;
      line = previous;
    }
    return new Command(reader, 'lines', line, true);
  }
}
