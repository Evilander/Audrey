/**
 * Reads a shell command as the shell would run it.
 *
 * The words of a command are not yet what runs: `D=dist; rm -rf "$D"` removes
 * dist, `cd dist && rm a.js` a file in it, and `$(which git) push` pushes. This
 * follows variables, loops, arrays, braces and directory changes within one
 * command, and leaves an UNKNOWN mark for whatever only the running shell can
 * fill in. Where a value depends on which way the command goes, every value it
 * may have is kept, because one of them being forbidden is what matters.
 */

import { statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  absolutePath,
  expandBraces,
  NOWHERE,
  readSmallFile,
  UNKNOWN,
  userName,
} from './action-path.js';
import { checkoutRoot } from './project.js';
import {
  shellCommandSegments,
  showSigns,
  type ShellCommandSegment,
  type ShellWord,
} from './shell-command.js';

export interface CommandWord {
  text: string;
  /** Some part of it was quoted, so it is never a keyword. */
  quoted?: boolean;
  /** Some part of it came out of a variable or another command. */
  filled?: boolean;
  /** What the shell fills in here may be several words. */
  open?: boolean;
  /** What it fills in is not just a variable this command never set, which holds a name. */
  strange?: boolean;
}

export type Variables = Map<string, string[]>;

/** One simple command with its words expanded as far as the text tells. */
export interface ReadCommand {
  words: CommandWord[];
  targets: string[];
  inputs: string[];
  /** Text it is given on its input. */
  stdin: string[];
  piped: boolean;
  /** The operators between the command before and this one. */
  separators: string[];
  /** Directories it may run in: more than one after a `cd` that may fail. */
  directories: string[];
  variables: Variables;
  budget: Budget;
}

/** What reading one action may still cost, shared by everything nested in it. */
export interface Budget {
  /** How many more commands may be read. */
  left: number;
  /** When to give up, on the clock of `performance.now`. */
  until: number;
}

export interface ReaderStart {
  directories?: string[];
  variables?: Variables;
  budget?: Budget;
  definesNames?: boolean;
}

// Past these a command is not read at all. A hook has seconds to answer, and
// running out of them would let the command through.
const MAX_COMMANDS = 2000;
const MAX_WORDS = 10_000;
const MAX_NESTED_READS = 500;
const MAX_READING_MS = 3000;
const MAX_VARIANTS = 16;
const MAX_DIRECTORIES = 4;
const ASSIGNMENT = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?(\+?)=([^]*)$/;
const DECLARES = /^(?:export|declare|typeset|local|readonly)$/;
const KEYWORD = /^(?:!|if|then|else|elif|while|until|do|time)$/;
const EXPANSION =
  /\$\(\)|\$\{([A-Za-z_]\w*)\}|\$\{([A-Za-z_]\w*)\[[@*]\]\}|\$\{[^}]*\}|\$([A-Za-z_]\w*)|\$([0-9@*])|\$[#?$!-]|\$|`/g;
// A `$` in front of one of these is only a dollar sign.
const PLAIN_DOLLAR = /^(?:$|[\s/.,:)"'|%^+=\]])/;

export const newBudget = (): Budget => ({
  left: MAX_NESTED_READS,
  until: performance.now() + MAX_READING_MS,
});

const isSpent = ({ left, until }: Budget): boolean => left < 0 || performance.now() > until;

/** The branch checked out at a directory, from its HEAD. */
export function currentBranch(directory: string): string | undefined {
  try {
    const root = checkoutRoot(directory);
    const git = join(root, '.git');
    const folder = statSync(git).isDirectory()
      ? git
      : resolve(root, (readSmallFile(git) ?? '').replace(/^gitdir:\s*/, '').trim());
    return /^ref: refs\/heads\/(\S+)/.exec(readSmallFile(join(folder, 'HEAD')) ?? '')?.[1];
  } catch {
    return undefined;
  }
}

// These print one path or name, whatever it is on this machine.
const PRINTS_NAME =
  /^\s*(?:npm (?:bin|root|prefix)(?: -g)?|brew --prefix(?: [\w@.-]+)?|go env \w+|xcode-select -p|uname(?: -\w)?)\s*$/;

// These print settings for the shell that evaluates them, and no command that a
// rule could be about.
const PRINTS_SETUP =
  /^\s*(?:(?:\/opt\/homebrew\/bin\/|\/usr\/local\/bin\/|\/home\/linuxbrew\/\.linuxbrew\/bin\/)?brew shellenv|ssh-agent(?: -s)?|(?:fnm|opam|luarocks) (?:env|path)|(?:pyenv|rbenv|nodenv|jenv|goenv|starship|zoxide|atuin) init|direnv (?:hook|export)|mise (?:activate|env)|rtx activate|dircolors)(?: [\w= -]+)?\s*$/;

/** What a substitution prints, for the few commands whose output is known beforehand. */
function outputOf(body: string, shell: Shell): string {
  // Unless the command has given one of those names to something else.
  if (PRINTS_SETUP.test(body) && !shell.definesNames) return ':';
  const commands = readCommand(body, {
    directories: shell.directories,
    variables: shell.variables,
    budget: shell.budget,
    definesNames: shell.definesNames,
  });
  const [command] = commands ?? [];
  if (!command || commands!.length > 1 || command.targets.length > 0 || command.inputs.length > 0)
    return UNKNOWN;
  const [program, ...args] = command.words.map(word => word.text);
  const directory = command.directories[0]!;
  if (args.some(arg => arg.includes(UNKNOWN))) return UNKNOWN;
  switch (program) {
    case 'echo':
      return args.filter((arg, index) => index > 0 || arg !== '-n').join(' ');
    case 'pwd':
      return directory;
    case 'which':
      return args.length === 1 ? args[0]! : UNKNOWN;
    case 'command':
      return args.length === 2 && args[0] === '-v' ? args[1]! : UNKNOWN;
    case 'mktemp':
      return join(tmpdir(), 'mktemp');
    case 'whoami':
      return userName() ?? UNKNOWN;
    case 'date':
      return (args.find(arg => arg.startsWith('+'))?.slice(1) ?? '0').replace(/%-?\w/g, '0');
    case 'git':
      break;
    default:
      return UNKNOWN;
  }
  const query = args.join(' ');
  if (query === 'rev-parse --show-toplevel') return checkoutRoot(directory);
  if (/^rev-parse (?:--short(?:=\d+)? )?HEAD$/.test(query)) return '0000000';
  if (
    /^(?:branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short HEAD)$/.test(query)
  )
    return currentBranch(directory) ?? UNKNOWN;
  return UNKNOWN;
}

class Shell {
  /** The command defines a function or an alias, or says where to look for programs. */
  readonly definesNames: boolean;
  directories: string[];
  variables: Variables;
  readonly budget: Budget;
  private previous = UNKNOWN;
  private readonly outer: Array<{ directories: string[]; previous: string }> = [];

  constructor({
    directories = [NOWHERE],
    variables = new Map(),
    budget = newBudget(),
    definesNames = false,
  }: ReaderStart) {
    this.definesNames = definesNames;
    this.budget = budget;
    this.directories = directories;
    this.variables = new Map(variables);
  }

  enter(): void {
    this.outer.push({ directories: this.directories, previous: this.previous });
  }

  leave(): void {
    Object.assign(this, this.outer.pop());
  }

  private valuesOf(name: string): string[] {
    const known = this.variables.get(name);
    if (known) return known;
    switch (name) {
      case 'HOME':
        return [homedir()];
      case 'PWD':
        return this.directories;
      case 'OLDPWD':
        return [this.previous];
      case 'TMPDIR':
        return [tmpdir()];
      case 'SHELL':
        return ['sh'];
      case 'USER':
      case 'LOGNAME':
        return [userName() ?? UNKNOWN];
      default:
        return [UNKNOWN];
    }
  }

  /** Adds a value a variable may have. An earlier one may still hold: `if` is not followed. */
  assign(name: string, values: string[], append = false): void {
    const known = this.variables.get(name) ?? [];
    const added = append
      ? (known.length > 0 ? known : ['']).flatMap(old => values.map(value => old + value))
      : values;
    this.variables.set(name, [...new Set([...known, ...added])].slice(-MAX_VARIANTS));
  }

  /** The ways a word may read, each a list of the words the shell makes of it. */
  private expand(word: ShellWord): CommandWord[][] {
    const { quoted } = word;
    const texts = word.expands ? expandBraces(word.text) : [word.text];
    if (word.expands && texts[0] === UNKNOWN)
      return [[{ text: UNKNOWN, filled: true, open: true }]];
    if (!word.live) return [texts.map(text => ({ text: showSigns(text), quoted }))];
    let variants: CommandWord[][] = [[]];
    const splitsAt = word.expands ? this.fieldSeparators() : [/\s+/];
    if (splitsAt.length === 0) return [[{ text: UNKNOWN, filled: true, open: true }]];
    for (const text of texts) {
      const next = this.fill(text, word).flatMap(({ text: filled, list, open }) => {
        const splits = word.expands || list;
        return splitsAt.map(separator =>
          (splits ? filled.split(separator).filter(Boolean) : [filled]).map(
            (part): CommandWord => ({
              text: showSigns(part),
              quoted,
              filled: true,
              ...(splits && open ? { open } : {}),
              ...(open ? { strange: open } : {}),
            }),
          ),
        );
      });
      variants = variants.flatMap(before => next.map(after => [...before, ...after]));
      if (variants.length > MAX_VARIANTS) return [[{ text: UNKNOWN, filled: true, open: true }]];
    }
    return variants;
  }

  /** Where a value is split into words, in each way it may be. None when that is not known. */
  private fieldSeparators(): RegExp[] {
    const signs = (this.variables.get('IFS') ?? []).join('').replace(/\s/g, '');
    if (signs === '') return [/\s+/];
    if (signs.includes(UNKNOWN)) return [];
    return [/\s+/, new RegExp(`[\\s${signs.replace(/[\]\\^-]/g, '\\$&')}]+`)];
  }

  private fill(
    text: string,
    { fills }: ShellWord,
  ): Array<{ text: string; list: boolean; open: boolean }> {
    let variants = [''];
    let list = false;
    // A variable this command never set comes from the environment, where it is
    // a path or a name and not a command in disguise.
    let open = false;
    let copied = 0;
    let filled = 0;
    // A quoted `$()` next to a real one leaves no telling which is which.
    const matched = text.split('$()').length - 1 === fills.length;
    for (const match of text.matchAll(EXPANSION)) {
      const [found, braced, array, plain, positional] = match;
      const name = braced ?? array ?? plain ?? positional;
      list ||= array !== undefined || positional === '@' || positional === '*';
      let values = [UNKNOWN];
      let single = name !== undefined && positional === undefined && !this.variables.has(name);
      if (name !== undefined) values = this.valuesOf(name);
      else if (found === '$()') {
        const body = matched ? fills[filled++] : undefined;
        single = body !== undefined && PRINTS_NAME.test(body);
        if (body !== undefined) values = [body.startsWith('(') ? '0' : outputOf(body, this)];
      } else if (found === '$!') values = ['', '0'];
      else if (/^\$[#?$-]$/.test(found)) values = ['0'];
      else if (found === '$' && PLAIN_DOLLAR.test(text.slice(match.index + 1))) values = ['$'];
      open ||= !single && values.some(value => value.includes(UNKNOWN));
      const literal = text.slice(copied, match.index);
      variants = variants.flatMap(before => values.map(value => before + literal + value));
      if (variants.length > MAX_VARIANTS) return [{ text: UNKNOWN, list: false, open: true }];
      copied = match.index + found.length;
    }
    return variants.map(before => ({ text: before + text.slice(copied), list, open }));
  }

  /** Every reading of a list of words. Past a limit, a word that has several is unknown. */
  expandAll(words: ShellWord[]): CommandWord[][] {
    let variants: CommandWord[][] = [[]];
    for (const word of words) {
      let next = this.expand(word);
      if (variants.length * next.length > MAX_VARIANTS) {
        next = [[{ text: UNKNOWN, filled: true, open: true }]];
      }
      variants = variants.flatMap(before => next.map(after => [...before, ...after]));
    }
    return variants;
  }

  texts(words: ShellWord[]): string[] {
    return words.flatMap(word => this.expand(word).flat()).map(word => word.text);
  }

  /** Carries over to later commands what this one sets, whichever way it reads. */
  settleAll(variants: CommandWord[][], followed: string | undefined): void {
    const { directories, previous } = this;
    const reached = new Set<string>();
    for (const words of variants) {
      Object.assign(this, { directories, previous });
      this.settle(words, followed);
      for (const directory of this.directories) reached.add(directory);
    }
    if (reached.size > 0) this.directories = [...reached].slice(0, MAX_DIRECTORIES);
  }

  private settle(words: CommandWord[], followed: string | undefined): void {
    let rest = words.map(word => word.text);
    while (rest[0] !== undefined && KEYWORD.test(rest[0])) rest = rest.slice(1);
    const [program = '', ...args] = rest;
    if (ASSIGNMENT.test(program)) {
      if (rest.every(word => ASSIGNMENT.test(word))) this.assignWords(rest);
    } else if (DECLARES.test(program)) this.assignWords(args);
    else if (program === 'for' || program === 'select') {
      this.assign(args[0] ?? '', args[1] === 'in' ? args.slice(2) : [UNKNOWN]);
    } else if (/^(?:read|mapfile|readarray|getopts|printf)$/.test(program)) {
      const names = program === 'printf' ? args.filter((_, i) => args[i - 1] === '-v') : args;
      for (const name of names) if (/^[A-Za-z_]\w*$/.test(name)) this.assign(name, [UNKNOWN]);
    } else if (program === 'cd' || program === 'pushd' || program === 'chdir') {
      this.changeDirectory(
        args.find(arg => arg === '-' || !arg.startsWith('-')),
        followed,
      );
    } else if (program === 'popd') this.changeDirectory('-', followed);
  }

  private assignWords(words: string[]): void {
    for (const word of words) {
      const [, name, append, value] = ASSIGNMENT.exec(word) ?? [];
      if (name) this.assign(name, [value!], append === '+');
    }
  }

  private changeDirectory(target = homedir(), followed: string | undefined): void {
    const next = this.directories.map(directory =>
      target === '-' ? this.previous : absolutePath(target, directory),
    );
    // Behind `;` the next command also runs when there was nowhere to go.
    const sure = followed === '&&' || next.every(isDirectory);
    this.previous = this.directories[0]!;
    const possible = sure ? next : [...next, ...this.directories];
    this.directories = [...new Set(possible)].slice(0, MAX_DIRECTORIES);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const COMPARES = /^(?:==?|!=|=~|-(?:eq|ne|lt|le|gt|ge|nt|ot|ef))$/;

/** Marks what stands behind a `&&` or `||` inside `[[ ]]`, where no command can. */
function conditionParts(segments: ShellCommandSegment[]): Set<number> {
  const parts = new Set<number>();
  let open = false;
  for (const [index, { words }] of segments.entries()) {
    const texts = words.map(word => (word.quoted ? '' : word.text));
    const start = texts.findIndex(text => !KEYWORD.test(text));
    const closed = texts.at(-1) === ']]';
    if (open) {
      const test = texts.filter(text => text !== '!' && text !== ']]');
      const isTest =
        (test.length === 3 && COMPARES.test(test[1]!)) ||
        (test.length === 2 && /^-[A-Za-z]$/.test(test[0]!));
      if (isTest) parts.add(index);
      open = isTest && !closed;
    } else open = texts[start] === '[[' && !closed;
  }
  return parts;
}

/** Marks the `a|b)` patterns of a `case`, which stand where a command would. */
function casePatterns(segments: ShellCommandSegment[]): Set<number> {
  const patterns = new Set<number>();
  let open = 0;
  for (const [index, { words, separators }] of segments.entries()) {
    const first = words[0]?.text;
    const [next] = segments[index + 1]?.separators ?? [];
    if (first === 'case') open += 1;
    else if (first === 'esac') open -= 1;
    else if (
      open > 0 &&
      words.length === 1 &&
      (next === ')' || next === '|') &&
      (separators.some(op => /^(?:;;|\n|\()$/.test(op)) || patterns.has(index - 1))
    )
      patterns.add(index);
  }
  return patterns;
}

/**
 * The simple commands of a compound one with their words expanded, in the
 * order they run. Undefined when the command cannot be parsed in full.
 */
export function readCommand(command: string, start: ReaderStart = {}): ReadCommand[] | undefined {
  const segments = shellCommandSegments(command);
  if (!segments || segments.length > MAX_COMMANDS) return undefined;
  if (segments.reduce((sum, { words }) => sum + words.length, 0) > MAX_WORDS) return undefined;
  const definesNames =
    start.definesNames || /\(\s*\)|\b(?:function|alias|hash)\b|\bPATH\+?=/.test(command);
  const shell = new Shell({ ...start, definesNames });
  // A long text read over and over costs as much as many short ones.
  shell.budget.left -= 1 + Math.floor(segments.length / 10);
  if (isSpent(shell.budget)) return undefined;
  const patterns = casePatterns(segments);
  const conditions = conditionParts(segments);
  const commands: ReadCommand[] = [];
  let array: { name: string; append: boolean } | undefined;
  for (const [index, segment] of segments.entries()) {
    const before = segments[index - 1];
    const closesPattern = patterns.has(index - 1) || before?.words[0]?.text === 'case';
    for (const [place, operator] of segment.separators.entries()) {
      if (operator === '(') shell.enter();
      else if (operator === ')' && !(place === 0 && closesPattern)) shell.leave();
    }
    if (patterns.has(index) || conditions.has(index)) continue;
    if (isSpent(shell.budget)) return undefined;

    const variants = shell.expandAll(segment.words);
    // `files=(a b)` reaches us as an assignment and then words in parentheses.
    if (array && segment.separators.join('') === '(') {
      const values = variants.map(words => words.map(word => word.text).join(' '));
      const { name, append } = array;
      shell.assign(name, append ? values.map(value => ` ${value}`) : values, append);
      array = undefined;
      continue;
    }
    const next = segments[index + 1]?.separators ?? [];
    const last = ASSIGNMENT.exec(segment.words.at(-1)?.text ?? '');
    array =
      last?.[3] === '' && next.join('') === '('
        ? { name: last[1]!, append: last[2] === '+' }
        : undefined;

    for (const words of variants) {
      commands.push({
        words,
        targets: shell.texts(segment.targets),
        inputs: shell.texts(segment.inputs),
        stdin: segment.stdin.map(text => shell.texts([{ ...text, expands: false }]).join('\n')),
        piped: segment.piped,
        separators: segment.separators,
        directories: shell.directories,
        variables: new Map(shell.variables),
        budget: shell.budget,
      });
    }
    if (array) continue;
    shell.settleAll(variants, next[0]);
  }
  return commands;
}
