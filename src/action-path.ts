/**
 * Which place on disk a path names, whatever way it is written.
 *
 * A rule says `dist/` or `~`; an action says `./dist/../dist/a.js`, `$HOME/*`
 * or `/repo/dist` through a symlink. Both are resolved to an absolute path
 * before they are compared. A path the command does not spell out in full, a
 * glob or a variable, is compared as the pattern it is: a glob reaches every
 * name it matches, and an unknown part may be anything.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';

/** Whether something applies, when the action may not say enough to tell. */
export type Match = 'no' | 'maybe' | 'yes';

/** Stands in a word for text that only the running shell knows. */
export const UNKNOWN = '\uE002';
/** The directory of an action that does not say where it runs. */
export const NOWHERE = '/\uE003';
// What an unknown part is read as when asking what holds whatever it is.
const SOMETHING = '\uE004';

/** Ends a rule's path that names a kind of file: `.env files`. */
export const KIND_OF_FILE = ' files';

// Two spellings of one name open the same file on these systems.
const IGNORES_CASE = process.platform === 'darwin' || process.platform === 'win32';
const fold = (value: string): string => (IGNORES_CASE ? value.toLowerCase() : value);

const MATCHES: Match[] = ['no', 'maybe', 'yes'];
export const bothMatch = (a: Match, b: Match): Match =>
  MATCHES[Math.min(MATCHES.indexOf(a), MATCHES.indexOf(b))]!;

export const eitherMatch = (a: Match, b: Match): Match =>
  MATCHES[Math.max(MATCHES.indexOf(a), MATCHES.indexOf(b))]!;

/** The best match among some, stopping at the first that is certain. */
export function bestMatch<T>(items: Iterable<T>, match: (item: T) => Match): Match {
  let best: Match = 'no';
  for (const item of items) {
    const next = match(item);
    if (next === 'yes') return next;
    if (next === 'maybe') best = next;
  }
  return best;
}

/** `a{b,c}` -> ab, ac. A range such as `{1..9}` is left for the shell to know. */
export function expandBraces(text: string, limit = 32): string[] {
  const list = /\{([^{}]*,[^{}]*)\}/.exec(text);
  if (!list) return [text.replace(/\{[^{}\s]+\.\.[^{}\s]+\}/g, UNKNOWN)];
  const [before, after] = [text.slice(0, list.index), text.slice(list.index + list[0].length)];
  return list[1]!
    .split(',')
    .slice(0, limit)
    .flatMap(item => expandBraces(`${before}${item}${after}`, limit))
    .slice(0, limit);
}

/** `~`, `$HOME` and `~me` are the home directory; `~someone` is not. */
const spelledOut = (path: string): string =>
  path
    .normalize('NFC')
    .replace(/^file:\/\//i, '')
    .replace(/^(?:~([^\\/]*)|\$HOME|\$\{HOME\})(?=[\\/]|$)/, (home, user?: string) =>
      user && user !== userInfo().username ? home : homedir(),
    )
    .replace(/[\\/]+/g, '/')
    .replace(/^[A-Z]:(?=\/|$)/, drive => drive.toLowerCase());

const isAbsolute = (path: string): boolean => /^(?:\/|[a-z]:(?:\/|$)|\uE002)/.test(path);

/** Resolves a path against `directory`, following `.` and `..` as text. */
export function absolutePath(path: string, directory = NOWHERE): string {
  const spelled = spelledOut(path);
  const parts: string[] = [];
  const full = isAbsolute(spelled) ? spelled : `${directory}/${spelled}`;
  for (const part of full.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return /^(?:[a-z]:|\uE002)/.test(full) ? parts.join('/') : `/${parts.join('/')}`;
}

const realPaths = new Map<string, string>();

/** The path with the symlinks in it followed, as far as it exists. */
function realPath(path: string): string {
  if (path.startsWith(NOWHERE) || path.startsWith(UNKNOWN)) return path;
  const known = realPaths.get(path);
  if (known !== undefined) return known;
  // Kept for the action at hand only: a server that checks the next one may
  // find the link moved.
  if (realPaths.size === 0) setImmediate(() => realPaths.clear());
  const real = followLinks(path);
  realPaths.set(path, real);
  return real;
}

function followLinks(path: string): string {
  const parts = path.split('/');
  for (let known = parts.length; known > 1; known--) {
    const head = parts.slice(0, known).join('/');
    if (/[*?[\uE002]/.test(head)) continue;
    try {
      const real = realpathSync.native(head).replace(/\\/g, '/');
      return absolutePath([real, ...parts.slice(known)].join('/'));
    } catch {
      // Not there yet: ask about the folder it is in.
    }
  }
  return path;
}

const PATTERN_PART = /\*\*\/?|\[[^\]/]+\]|[^]/g;

interface PatternPart {
  text: string;
  /** Takes any number of characters, `/` included. */
  any: boolean;
  /** Takes any number of characters of one name. */
  run: boolean;
  /** Takes one character of a name. */
  one: boolean;
}

function patternParts(pattern: string): PatternPart[] {
  return (fold(pattern).match(PATTERN_PART) ?? []).map(text => ({
    text,
    any: text.startsWith('**') || text === UNKNOWN,
    run: text === '*',
    one: text === '?' || (text.length > 1 && text.startsWith('[')),
  }));
}

/**
 * Whether one path fits both patterns. It follows every way through the two at
 * once and visits each pair of positions one time: a regular expression
 * retries them one by one, and a dozen stars take minutes. A glob the shell
 * expands leaves out names that start with a dot, so `action` does as well.
 */
function patternsOverlap(rule: string, action: string): boolean {
  const [a, b] = [patternParts(rule), patternParts(action)];
  const width = b.length + 1;
  const seen = new Uint8Array((a.length + 1) * width);
  const open: number[] = [0];
  const visit = (i: number, j: number): void => {
    if (seen[i * width + j]) return;
    seen[i * width + j] = 1;
    open.push(i * width + j);
  };
  const takes = (part: PatternPart, char: string): boolean =>
    part.any || ((part.run || part.one) && char !== '/') || part.text === char;
  while (open.length > 0) {
    const at = open.pop()!;
    const [i, j] = [Math.floor(at / width), at % width];
    const [left, right] = [a[i], b[j]];
    if (!left && !right) return true;
    if (left && (left.any || left.run)) visit(i + 1, j);
    if (right && (right.any || right.run)) visit(i, j + 1);
    if (!left || !right) continue;
    const startsName = i === 0 || a[i - 1]!.text.endsWith('/');
    const hidden = left.text === '.' && startsName && (right.run || right.one);
    const both =
      (takes(left, right.text) && !right.any && !right.run) ||
      (takes(right, left.text) && !left.any && !left.run && !hidden);
    if (!both) continue;
    const [nextLeft, nextRight] = [
      left.any || left.run ? i : i + 1,
      right.any || right.run ? j : j + 1,
    ];
    visit(nextLeft, nextRight);
  }
  return false;
}

/** Whether a word of the action, unknown parts and all, may be this text. */
export function couldBe(word: string, text: string): boolean {
  return patternsOverlap(text, word);
}

/** Tests a path that may have unknown parts: certain only if it holds whatever they are. */
function testPath(path: string, holds: (path: string) => boolean): Match {
  if (!path.includes(UNKNOWN)) return holds(path) ? 'yes' : 'no';
  if (holds(path.replaceAll(UNKNOWN, SOMETHING))) return 'yes';
  return holds(path) ? 'maybe' : 'no';
}

/** `dir/*`, `dir/.` and `dir/` are the place `dir` is. */
const placeOf = (path: string): string => path.replace(/(?:\/\*{1,2})+$/, '') || '/';

export interface PathContext {
  /** Directories the action may be running in. */
  directories: string[];
  /** The checkout it runs in, which a rule's relative path starts from. */
  root: string;
}

// `/`, `~`, `.` and `*` name one place. Read as a prefix or a glob, a rule
// about `rm -rf /` would cover every absolute path.
const namesPlace = (path: string): boolean => !/\w/.test(path.replace(/^\$\{?HOME\}?/, '~'));

/** Runs a check on a path as written and with its symlinks followed. */
function everyForm(path: string, context: PathContext, match: (path: string) => Match): Match {
  return bestMatch(context.directories, directory => {
    const absolute = absolutePath(path, directory);
    return bestMatch(new Set([absolute, realPath(absolute)]), match);
  });
}

function insideRoot(path: string, root: string): string | undefined {
  const [inner, outer] = [fold(path), fold(root === '/' ? '' : root)];
  return inner.startsWith(`${outer}/`) ? path.slice(outer.length + 1) : undefined;
}

const GLOB = /\*+|\?|\[[^\]/]+\]/g;

/**
 * Whether a glob takes in something a rule names, by looking at what is there:
 * `build/*` would match a `dist` in build, and there rarely is one.
 */
function globReaches(form: string, wanted: string, holds: (path: string) => boolean): Match {
  if (form.startsWith(NOWHERE)) return holds(form) ? 'maybe' : 'no';
  const parts = form.split('/');
  const first = parts.findIndex(part => part.search(GLOB) !== -1);
  const folder = parts.slice(0, first).join('/') || '/';
  if (first < parts.length - 1 || parts[first]!.startsWith('**')) {
    return !wanted.includes('*') && existsSync(`${folder}/${wanted}`) && holds(form) ? 'yes' : 'no';
  }
  try {
    const found = readdirSync(folder).some(
      name => patternsOverlap(name, parts[first]!) && holds(`${folder}/${name}`),
    );
    return found ? 'yes' : 'no';
  } catch {
    return 'no';
  }
}

/** Whether an action's path is the one a rule names, or lies inside it. */
export function pathMatches(pattern: string, path: string, context: PathContext): Match {
  if (pattern.endsWith(KIND_OF_FILE)) {
    // `.env files` are .env and .env.local; `.sql files` are named *.sql.
    const kind = pattern.slice(0, -KIND_OF_FILE.length);
    return everyForm(path, context, form =>
      testPath(form.split('/').pop()!, name =>
        [`*${kind}`, `${kind}.*`].some(names => patternsOverlap(names, name)),
      ),
    );
  }
  if (namesPlace(pattern)) return samePlace(pattern, path, context);
  return bestMatch(expandBraces(pattern), one => {
    const spelled = spelledOut(one);
    const wanted = placeOf(spelled.replace(/\/$/, ''));
    const holds = (rule: string) => (form: string) =>
      patternsOverlap(rule, form) || (!wanted.includes('*') && patternsOverlap(`${rule}/**`, form));
    if (isAbsolute(spelled) || /^\.{1,2}\//.test(spelled)) {
      const rule = absolutePath(wanted, context.root);
      return bestMatch(new Set([rule, realPath(rule)]), form =>
        everyForm(path, context, candidate => testPath(candidate, holds(form))),
      );
    }
    const roots = new Set([context.root, realPath(context.root)]);
    const names = (form: string): boolean => {
      const inside = [...roots].map(root => insideRoot(form, root)).find(Boolean);
      return holds(`**/${wanted}`)(inside ?? form.replace(/^\//, ''));
    };
    return everyForm(path, context, form => {
      const named = testPath(form.replace(GLOB, SOMETHING), names);
      return named === 'no' && form.search(GLOB) !== -1 ? globReaches(form, wanted, names) : named;
    });
  });
}

/** Whether two paths are one place: `~`, `$HOME/` and `/Users/me/*`. */
export function samePlace(pattern: string, path: string, context: PathContext): Match {
  return bestMatch(context.directories, directory => {
    const rule = placeOf(absolutePath(pattern, directory));
    const forms = new Set([rule, realPath(rule)]);
    return everyForm(path, { ...context, directories: [directory] }, form =>
      testPath(placeOf(form), place => [...forms].some(one => patternsOverlap(one, place))),
    );
  });
}

/** Whether what a rule names lies below an action's path, so that removing one removes both. */
export function liesBelow(pattern: string, path: string, context: PathContext): Match {
  if (pattern.endsWith(KIND_OF_FILE)) return 'no';
  const starts = namesPlace(pattern) ? context.directories : [context.root];
  return bestMatch(starts, start => {
    const rule = placeOf(absolutePath(pattern, start));
    return bestMatch(new Set([rule, realPath(rule)]), one =>
      everyForm(path, context, form =>
        testPath(form, above => patternsOverlap(one, `${above === '/' ? '' : above}/**`)),
      ),
    );
  });
}

/** The absolute path a rule names in this checkout, when it is one path and not a pattern. */
export function namedFile(pattern: string, context: PathContext): string | undefined {
  if (pattern.endsWith(KIND_OF_FILE) || /[*?[{]/.test(pattern)) return undefined;
  return absolutePath(pattern, context.root);
}

/** Whether a path is inside a folder or, for `removes`, holds the folder itself. */
export function reachesInto(
  folder: string,
  path: string,
  directories: string[],
  removes = false,
): boolean {
  const context = { directories, root: folder };
  const targets = new Set([absolutePath(folder), realPath(absolutePath(folder))]);
  return [...targets].some(
    target =>
      everyForm(path, context, form => {
        // An unknown path may be anywhere, which is no reason to call it this one.
        const known = form.replaceAll(UNKNOWN, SOMETHING);
        const inside =
          patternsOverlap(target, known) ||
          patternsOverlap(`${target}/**`, known) ||
          (removes && patternsOverlap(target, `${known === '/' ? '' : known}/**`));
        return inside ? 'yes' : 'no';
      }) === 'yes',
  );
}

const MAX_SMALL_FILE_BYTES = 256 * 1024;

/**
 * The text of an ordinary file of modest size. Undefined for anything else: to
 * open a pipe or a device is to wait for whoever holds the other end.
 */
export function readSmallFile(path: string, maxBytes = MAX_SMALL_FILE_BYTES): string | undefined {
  try {
    const found = statSync(path);
    return found.isFile() && found.size <= maxBytes ? readFileSync(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}
