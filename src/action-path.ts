/**
 * Which place on disk a path names, whatever way it is written.
 *
 * A rule says `dist/` or `~`; an action says `./dist/../dist/a.js`, `$HOME/*`
 * or `/repo/dist` through a symlink. Both are resolved to an absolute path
 * before they are compared. A path the command does not spell out in full, a
 * glob or a variable, is compared as the pattern it is: a glob reaches every
 * name it matches, and an unknown part may be anything.
 */

import {
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname } from 'node:path';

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

interface BraceList {
  start: number;
  end: number;
  items: string[];
}

/** The first `{a,b}` that stands in no other. */
function outermostList(text: string): BraceList | undefined {
  const open: Array<{ start: number; commas: number[] }> = [];
  let found: BraceList | undefined;
  for (let at = 0; at < text.length; at++) {
    const sign = text[at];
    if (sign === '{') open.push({ start: at, commas: [] });
    else if (sign === ',') open.at(-1)?.commas.push(at);
    else if (sign === '}') {
      const list = open.pop();
      // `${X,,}` is a variable.
      if (!list || list.commas.length === 0 || text[list.start - 1] === '$') continue;
      const cuts = [list.start, ...list.commas, at];
      const items = cuts.slice(1).map((cut, index) => text.slice(cuts[index]! + 1, cut));
      found = { start: list.start, end: at + 1, items };
      // One that is still open may turn out not to be a list.
      if (open.length === 0) return found;
    }
  }
  return found;
}

/**
 * `a{b,c}` -> ab, ac. A range such as `{1..9}` is left for the shell to know,
 * and so is a word that comes to more than `limit` of them: every level of
 * nesting could double the work.
 */
export function expandBraces(text: string, limit = 32): string[] {
  const words: string[] = [];
  const open = [text];
  for (let steps = 0; open.length > 0; steps++) {
    if (steps > 2 * limit || words.length + open.length > limit) return [UNKNOWN];
    const next = open.shift()!;
    const list = outermostList(next);
    if (!list) words.push(next.replace(/\{[^{}\s]+\.\.[^{}\s]+\}/g, UNKNOWN));
    else {
      const [before, after] = [next.slice(0, list.start), next.slice(list.end)];
      open.unshift(...list.items.slice(0, limit + 1).map(item => `${before}${item}${after}`));
    }
  }
  return words;
}

/** Nothing for a user the system has no entry for, as in some containers. */
export function userName(): string | undefined {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}

/** Where `~user` leads. `~+` is the directory the shell is in. */
function homeOf(user = ''): string {
  if (user === '' || user === basename(homedir()) || user === userName()) return homedir();
  if (user === '+') return '.';
  if (user === 'root') return process.platform === 'darwin' ? '/var/root' : '/root';
  return `${dirname(homedir())}/${user}`;
}

/** `~`, `$HOME` and `~me` are the home directory; `~someone` is not. */
const spelledOut = (path: string): string =>
  path
    .normalize('NFC')
    .replace(/^file:\/\//i, '')
    .replace(/^(?:~([^\\/]*)|\$HOME|\$\{HOME\})(?=[\\/]|$)/, (_, user?: string) => homeOf(user))
    .replace(/[\\/]+/g, '/')
    .replace(/^[A-Z]:(?=\/|$)/, drive => drive.toLowerCase());

const isAbsolute = (path: string): boolean => /^(?:\/|[a-z]:(?:\/|$)|\uE002)/.test(path);

// macOS shows its data volume under two names, and no link leads from one to
// the other.
const OTHER_NAME = process.platform === 'darwin' ? /^\/System\/Volumes\/Data(?=\/|$)/i : undefined;

/** Resolves a path against `directory`, following `.` and `..` as text. */
export function absolutePath(path: string, directory = NOWHERE): string {
  const spelled = spelledOut(path);
  const parts: string[] = [];
  const full = isAbsolute(spelled) ? spelled : `${directory}/${spelled}`;
  for (const part of full.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  if (/^(?:[a-z]:|\uE002)/.test(full)) return parts.join('/');
  const absolute = `/${parts.join('/')}`;
  return OTHER_NAME ? absolute.replace(OTHER_NAME, '') || '/' : absolute;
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
function patternsOverlap(rule: string, action: string, takesHidden = false): boolean {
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
    const hidden = !takesHidden && left.text === '.' && startsName && (right.run || right.one);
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
  /** Names the action leaves out of what it goes through. */
  except?: string[];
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
const isGlob = (path: string): boolean => path.search(GLOB) !== -1;

/** The folder a glob starts from. */
function globFolder(form: string): string {
  const parts = form.split('/');
  return parts.slice(0, parts.findIndex(isGlob)).join('/') || '/';
}

const MAX_ENTRIES = 4000;
const MAX_LISTED = 12_000;
// Nobody writes a rule about what is in these, and they hold most of the files.
const NOT_WORTH_A_LOOK = new Set(['node_modules', '.git']);

function statOf(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

const listings = new Map<string, Dirent[]>();
let listed = 0;

/** What is in a folder. Undefined once an action has led to more than there is time to read. */
function entriesOf(folder: string): Dirent[] | undefined {
  const known = listings.get(folder);
  if (known || listed > MAX_LISTED) return known;
  if (listings.size === 0) {
    setImmediate(() => {
      listings.clear();
      listed = 0;
    });
  }
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    // Nothing can be found in a folder that cannot be read.
  }
  listed += entries.length + 1;
  listings.set(folder, entries);
  return entries;
}

/**
 * Looks for something at or below a path, nearest first. "maybe" when there is
 * more than it can go through in the time a hook has.
 */
export function look(start: string, isIt: (path: string, isFolder: boolean) => boolean): Match {
  const found = statOf(start);
  if (!found) return 'no';
  if (isIt(start, found.isDirectory())) return 'yes';
  const folders = found.isDirectory() ? [start] : [];
  let seen = 0;
  for (let next = 0; next < folders.length; next++) {
    const folder = folders[next]!;
    const entries = entriesOf(folder);
    if (!entries) return 'maybe';
    for (const entry of entries) {
      seen += 1;
      if (seen > MAX_ENTRIES) return 'maybe';
      const path = `${folder === '/' ? '' : folder}/${entry.name}`;
      if (isIt(path, entry.isDirectory())) return 'yes';
      if (entry.isDirectory() && !NOT_WORTH_A_LOOK.has(entry.name)) folders.push(path);
    }
  }
  return 'no';
}

/** Whether a name or path with wildcards, as `--exclude` or `find` take them, fits a path. */
export function fitsFilter(filter: string, path: string): boolean {
  const pattern = filter.replace(/^(?:\.?\/)+/, '').replace(/\/$/, '');
  // The dot of a hidden file is a character like any other here.
  return [`**/${pattern}`, `**/${pattern}/**`].some(form => patternsOverlap(path, form, true));
}

interface NamedPlaces {
  places: string[];
  /** Everything below the folder was seen. */
  complete: boolean;
}

const namedPlaces = new Map<string, NamedPlaces>();

/** Everything below a folder that a rule names, without what lies inside of that. */
function placesBelow(
  folder: string,
  wanted: string,
  holds: (path: string) => boolean,
): NamedPlaces {
  const key = `${folder}\n${wanted}`;
  const known = namedPlaces.get(key);
  if (known) return known;
  if (namedPlaces.size === 0) setImmediate(() => namedPlaces.clear());
  const places: string[] = [];
  const seen = look(folder, path => {
    if (holds(path) && !places.some(place => path.startsWith(`${place}/`))) places.push(path);
    return places.length > MAX_PLACES;
  });
  const found = { places, complete: seen === 'no' };
  namedPlaces.set(key, found);
  return found;
}

const MAX_PLACES = 200;

/**
 * Whether a glob takes in something a rule names, by looking at what is there:
 * `build/*` would match a `dist` in build, and there rarely is one. `places`
 * are where the rule's file or folder would be.
 */
function globReaches(
  form: string,
  wanted: string,
  places: string[],
  holds: (path: string) => boolean,
  except: string[] = [],
): Match {
  if (!holds(form)) return 'no';
  if (form.startsWith(NOWHERE)) return 'maybe';
  const folder = globFolder(form);
  const takesIn = (path: string): boolean =>
    patternsOverlap(path, form) && !except.some(filter => fitsFilter(filter, path));
  const inPlaces = bestMatch(new Set(places), place => look(place, takesIn));
  if (inPlaces === 'yes') return inPlaces;
  const below = placesBelow(folder, wanted, holds);
  const inside = bestMatch(below.places, place => look(place, takesIn));
  if (inside === 'yes' || below.complete) return eitherMatch(inPlaces, inside);
  // Too much to go through. What is known then is what the glob can be called.
  const canName = places.some(place => patternsOverlap(basename(place), basename(form)));
  return canName ? 'maybe' : eitherMatch(inPlaces, inside);
}

const identities = new Map<string, string | undefined>();

/** What a path leads to on disk, whatever it is called: a hard link has the same. */
function identityOf(path: string): string | undefined {
  if (!identities.has(path)) {
    if (identities.size === 0) setImmediate(() => identities.clear());
    const found = statOf(path);
    identities.set(path, found?.isFile() ? `${found.dev}:${found.ino}` : undefined);
  }
  return identities.get(path);
}

function isSameFile(place: string, path: string): boolean {
  const identity = identityOf(place);
  return identity !== undefined && identityOf(path) === identity;
}

// The user wrote the rule, so its braces are not there to waste time.
const MAX_RULE_FORMS = 256;

/** Whether a file or folder of this name could be the one a rule names. */
export function mayName(pattern: string, name: string): boolean {
  if (!pattern.endsWith(KIND_OF_FILE)) return patternsOverlap(basename(pattern), name);
  const kind = pattern.slice(0, -KIND_OF_FILE.length);
  return [`*${kind}`, `${kind}.*`].some(names => patternsOverlap(names, name));
}

/** Whether an action's path is the one a rule names, or lies inside it. */
export function pathMatches(pattern: string, path: string, context: PathContext): Match {
  if (pattern.endsWith(KIND_OF_FILE)) {
    // `.env files` are .env and .env.local; `.sql files` are named *.sql.
    return everyForm(path, context, form =>
      testPath(form.split('/').pop()!, name => mayName(pattern, name)),
    );
  }
  if (namesPlace(pattern)) return samePlace(pattern, path, context);
  return bestMatch(expandBraces(pattern, MAX_RULE_FORMS), one => {
    const spelled = spelledOut(one);
    const wanted = placeOf(spelled.replace(/\/$/, ''));
    const holds = (rule: string, form: string): boolean =>
      patternsOverlap(rule, form) || (!wanted.includes('*') && patternsOverlap(`${rule}/**`, form));
    const isFixed = isAbsolute(spelled) || /^\.{1,2}\//.test(spelled);
    const place = absolutePath(wanted, context.root);
    const forms = [...new Set([place, realPath(place)])];
    const roots = new Set([context.root, realPath(context.root)]);
    const names = (form: string): boolean => {
      if (isFixed) return forms.some(rule => holds(rule, form));
      const inside = [...roots].map(root => insideRoot(form, root)).find(Boolean);
      return holds(`**/${wanted}`, inside ?? form.replace(/^\//, ''));
    };
    return everyForm(path, context, form => {
      const named = testPath(form.replace(GLOB, SOMETHING), names);
      if (named !== 'no') return named;
      if (!isGlob(form)) return forms.some(rule => isSameFile(rule, form)) ? 'yes' : 'no';
      const places = [...forms, ...(isFixed ? [] : [absolutePath(wanted, globFolder(form))])];
      return globReaches(form, one, wanted.includes('*') ? [] : places, names, context.except);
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
