/**
 * Finds where quoted, escaped and substituted text starts and ends, in shell
 * commands, JSON and code alike. These are functions and no patterns, because a
 * crafted text can make a pattern scan the same part again and again.
 */

// A longer command substitution counts as cut off.
const MAX_SUBSTITUTION = 4000;
// Behind more escaped quotes than this no other is looked for. It counts as
// missing, and what looks like the end of its text as the beginning of another.
const MAX_ESCAPED = 100;

/**
 * The quote at `at` with the backslashes that escape it, or ''. JSON in a
 * string has \" and JSON in that has \\\", so a quote ends only at its like.
 */
export function quoteAt(text: string, at: number): string {
  let end = at;
  while (end < at + 7 && text.charAt(end) === '\\') end++;
  const isQuote = text.charAt(end) === '"' || text.charAt(end) === "'";
  return isQuote && (end === at || (end - at) % 2 === 1) ? text.slice(at, end + 1) : '';
}

/**
 * The index after the bracket that closes the one at `start`, or -1. A quote
 * that does not close either ends the search at every level, which keeps the
 * time in proportion to the length.
 */
export function endOfParens(
  text: string,
  start: number,
  limit = Math.min(text.length, start + MAX_SUBSTITUTION),
): number {
  let depth = 0;
  for (let i = start; i < limit; i++) {
    const char = text.charAt(i);
    if (char === '\\') i++;
    else if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return i + 1;
    else if (char === '"' || char === "'") {
      const end = endOfPlainQuote(text, i, limit, 'substitution');
      if (end === -1) return -1;
      i = end - 1;
    }
  }
  return -1;
}

/**
 * The index after the quote that closes the one at `start`, or -1. Double
 * quotes hold escapes and substitutions, and single quotes hold one of their own
 * as '\'' or '"'"'.
 */
function endOfPlainQuote(
  text: string,
  start: number,
  limit: number,
  inside: 'line' | 'lines' | 'substitution',
): number {
  const quote = text.charAt(start);
  let isCutOff = false;
  for (let i = start + 1; i < limit; i++) {
    const char = text.charAt(i);
    if (char === quote) {
      const isHeld = quote === "'" && (text.startsWith(`'\\''`, i) || text.startsWith(`'"'"'`, i));
      if (!isHeld) return i + 1;
      i = text.indexOf("'", text.indexOf("'", i + 1) + 1);
    } else if (char === '\n' && inside === 'line') {
      return -1;
    } else if (quote === '"' && char === '\\') {
      i++;
    } else if (quote === '"' && !isCutOff && text.startsWith('$(', i)) {
      const end = endOfParens(text, i + 1, Math.min(limit, i + MAX_SUBSTITUTION));
      if (end !== -1) i = end - 1;
      else if (inside === 'substitution') return -1;
      else isCutOff = true;
    }
  }
  return -1;
}

/** The index after what closes `quote`, which stands at `start`, or -1. */
export function endOfQuote(
  text: string,
  start: number,
  quote: string,
  inside: 'line' | 'lines' = 'line',
): number {
  if (quote.length === 1) return endOfPlainQuote(text, start, text.length, inside);
  const limit = endOfLine(text, start);
  let at = text.indexOf(quote, start + quote.length);
  while (at !== -1 && at < limit && text.charAt(at - 1) === '\\') at = text.indexOf(quote, at + 1);
  return at === -1 || at >= limit ? -1 : at + quote.length;
}

export function endOfLine(text: string, start: number): number {
  const end = text.indexOf('\n', start);
  return end === -1 ? text.length : end;
}

/** Where the line of `at` starts, or how far back a long one is read. */
function startOfLine(text: string, at: number): number {
  const from = Math.max(0, at - 2000);
  return from + text.slice(from, at).lastIndexOf('\n') + 1;
}

/**
 * The index after the backtick that closes the one at `start`, or -1 if that
 * one runs no command. In Markdown it can also be the end of some code, with
 * prose after it up to the next code: then a space stands on both sides of the
 * prose, and an odd number of backticks before it on the line.
 */
export function endOfBackticks(text: string, start: number): number {
  const close = text.indexOf('`', start + 1);
  if (close === -1) return -1;
  const command = text.slice(start + 1, close);
  if (command.includes('\n') || !/^\s*[\w/$]/.test(command)) return -1;
  if (/^\s/.test(command) && /[\s([]$/.test(command)) {
    const line = text.slice(startOfLine(text, start), start);
    if (line.split('`').length % 2 === 0) return -1;
  }
  return close + 1;
}

/**
 * Whether the quote at `at` opens something, judged by its neighbours: `="a`
 * opens and `a",` closes. The quotes before it on the line decide the rest.
 */
export function opensQuote(text: string, at: number, quote: string): boolean {
  const before = text.charAt(at - 1);
  const after = text.charAt(at + quote.length);
  const canOpen = before === '' || /[\s=([{,:]/.test(before);
  const canClose = after === '' || /[\s,;)\]}:|&>]/.test(after);
  if (canOpen !== canClose) return canOpen;
  // An escaped one between two spaces is a character to a shell.
  if (canOpen && quote.length > 1) return false;
  const line = text.slice(startOfLine(text, at), at);
  let isOpen = false;
  for (let i = line.indexOf(quote); i !== -1; i = line.indexOf(quote, i + quote.length)) {
    if (line.charAt(i - 1) !== '\\') isOpen = !isOpen;
  }
  return !isOpen;
}

/** The index of the last quote like `quote` that ends before `before`, or -1. */
export function lastQuote(text: string, before: number, quote: string): number {
  let from = before - quote.length;
  for (let escaped = 0; from >= 0 && escaped <= MAX_ESCAPED; escaped++) {
    const at = text.lastIndexOf(quote, from);
    if (at <= 0 || text.charAt(at - 1) !== '\\') return at;
    from = at - 1;
  }
  return -1;
}

/** Whether a quote like `quote` was opened before `at` and is still open there. */
export function isInsideQuote(text: string, at: number, quote: string): boolean {
  const last = lastQuote(text, at, quote);
  return last !== -1 && opensQuote(text, last, quote);
}

/**
 * Whether the quote at `at` ends the text around a command or a value, as the
 * second one does in `sh -c "mysql -p"`, and starts no argument of its own.
 */
export function closesText(text: string, at: number, quote: string): boolean {
  const after = text.slice(at + quote.length, at + quote.length + 12);
  const punctuation = /^[)}\],:]+/.exec(after)?.[0];
  if (punctuation && after.startsWith(quote, punctuation.length)) return true;
  return /^(?:$|[\s)}\]>;|&,:.?<]|\\[nrt])/.test(after) && isInsideQuote(text, at, quote);
}

/** Splits a value into its quotes, if any, and what they enclose. */
export function unquote(value: string): { open: string; value: string; close: string } {
  const open = quoteAt(value, 0);
  const inner = value.slice(open.length);
  const close = open && inner.endsWith(open) ? open : '';
  return { open, value: inner.slice(0, inner.length - close.length), close };
}
