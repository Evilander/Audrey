/**
 * The files a command reads, writes and takes away, told from its program and
 * arguments.
 *
 * What stands behind a redirect is plain to see. `curl -o`, `tar -C`, `eslint
 * --fix` and `git checkout -- x` write files as well, and each says so in its
 * own way. A program this does not know may do anything with a file it is
 * given, which counts as "maybe".
 */

import { existsSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { absolutePath, NOWHERE, readSmallFile, UNKNOWN } from './action-path.js';
import type { Step } from './command-steps.js';

export const words = (value: string): Set<string> => new Set(value.split(' '));

const COPIERS = words('cp mv ln install rsync scp');
// What these print or page through is the content of their operands.
const READERS = words(
  'cat less more head tail bat batcat nl tac rev strings xxd od hexdump sort uniq cut fold ' +
    'column paste join comm diff cmp base64 zcat gzcat vi vim nvim nano emacs code open view ' +
    'pbcopy wc tee source . dd',
);
const SEARCHERS = words('grep egrep fgrep rg ag ack');
// Their first operand is a program of its own, not a file.
const FILTERS = words('sed awk gawk mawk nawk jq yq');
// They take a path and show nothing that is in the file.
const NAMES_ONLY = words(
  'ls ll rm rmdir unlink trash rimraf mkdir touch chmod chown chgrp ln stat file test [ [[ ' +
    'basename dirname realpath readlink echo printf cd pushd popd which type hash command export ' +
    'set unset find tree du df kill pkill killall for select case function done fi man help : true ' +
    'false',
);
const GIT_READS = words('show diff log blame annotate grep cat-file difftool archive hash-object');
// Their operands are data, so a name found there is not what they do.
export const OPERAND_PROGRAMS = new Set([
  ...READERS,
  ...SEARCHERS,
  ...FILTERS,
  ...NAMES_ONLY,
  ...words('cp mv tar zip unzip curl wget ssh scp rsync truncate install shred srm patch sponge'),
]);

const EDITORS = words('vi vim nvim nano emacs pico micro ed ex red');
// They take the file away and leave one with another name.
const PACKERS = words('gzip gunzip bzip2 bunzip2 xz unxz zstd unzstd compress uncompress');
// These rewrite what they are given unless they are told only to check it.
const FORMATTERS = words('black isort rustfmt swiftformat dos2unix unix2dos sd');
const ONLY_CHECKS = words('check diff c dry-run stdout output help version l t list');
const FORMATS_ON_REQUEST = words('gofmt goimports shfmt clang-format autopep8 yapf yq prettier');
const IN_PLACE = words(
  'write fix fix-all in-place inplace autocorrect autocorrect-all auto-correct apply overwrite',
);
// Options that name what a program writes, whatever the program.
const OUTPUT_NAMES =
  'output out outfile out-file outdir out-dir output-file output-dir outputfile outputdir ' +
  'output-directory output-path declarationdir declaration-dir outdirectory dest destination';
const OUTPUT_OPTIONS: Array<[programs: RegExp, short: string, long?: string]> = [
  [/^curl$/, 'oDc', 'dump-header cookie-jar trace trace-ascii'],
  [/^wget2?$/, 'OPoa', 'output-document directory-prefix append-output'],
  [/^(?:g?sort|patch|pandoc|cc|gcc|g\+\+|clang|clang\+\+|rustc|go|swiftc|dot|lessc|yacc)$/, 'o'],
  [/^(?:rollup|webpack|babel|tsup|swc)$/, 'od'],
  [/^unzip$/, 'd'],
  [/^tree$/, 'o'],
];
// Programs that only look at the files they are given, build from them, or hand
// them on. Any other one may write to them.
const LEAVES_OPERANDS = words(
  'serve http-server live-server vite webpack rollup esbuild tsup babel swc eslint stylelint ' +
    'oxlint tsc knip depcheck size-limit publint attw es-check shellcheck mypy pyright pylint ' +
    'flake8 ruff biome hadolint actionlint yamllint jsonlint markdownlint vitest jest mocha ava ' +
    'pytest playwright cypress c8 nyc xdg-open mdls otool nm objdump size ldd shasum sha1sum ' +
    'sha256sum sha512sum md5 md5sum cksum curl wget ssh audrey claude codex time env xargs ' +
    'concurrently nodemon watchexec entr fd fdfind lsof',
);

/** The values an option is given: apart, glued to it or behind `=`. */
export function optionValues(args: string[], short: string, long = ''): string[] {
  const names = words(long);
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--') break;
    if (!arg.startsWith('-')) continue;
    const [, name = '', value] = /^--?([A-Za-z][\w-]+)(?:=([^]*))?$/.exec(arg) ?? [];
    if (names.has(name.toLowerCase())) {
      values.push(value ?? args[++index] ?? '');
      continue;
    }
    const at = /^-[A-Za-z0-9#]/.test(arg)
      ? [...arg].findIndex((letter, place) => place > 0 && short.includes(letter))
      : -1;
    if (at === -1 || !/^[A-Za-z0-9#]*$/.test(arg.slice(1, at))) continue;
    values.push(arg.slice(at + 1).replace(/^=/, '') || (args[++index] ?? ''));
  }
  return values;
}

const hasAny = (flags: Set<string>, names: Set<string>): boolean =>
  [...flags].some(flag => names.has(flag));

/** `tar xf` is `tar -xf`. */
const tarArguments = ([mode = '', ...rest]: string[]): string[] =>
  /^[A-Za-z]+$/.test(mode) ? [`-${mode}`, ...rest] : [mode, ...rest];

/** The name a download is saved under when none is given. */
function downloadName(url: string): string | undefined {
  const path = url.replace(/^\w+:\/\/[^/]*/, '').replace(/[?#].*$/, '');
  return url.includes(UNKNOWN) ? UNKNOWN : basename(path) || undefined;
}

function downloads({ program, args = [], operands, flags }: Step): string[] {
  const [folder] = optionValues(args, program === 'curl' ? '' : 'P', 'output-dir directory-prefix');
  const named =
    program === 'curl'
      ? !args.some(arg => /^-[A-Za-z]*O|^--remote-name/.test(arg))
      : args.some(arg => /^-[A-Za-z]*O|^--output-document/.test(arg)) || flags.has('spider');
  if (named) return [];
  return operands.flatMap(url => {
    const name = downloadName(url);
    return name === undefined ? [] : [`${folder ?? '.'}/${name}`];
  });
}

/** Files that a patch changes, by the names in it. */
const patchedFiles = (patch: string): string[] =>
  [...patch.matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?([^\t\n]+)/gm)]
    .map(match => match[1]!)
    .filter(path => path !== '/dev/null');

function patchText({ operands, directories = [NOWHERE], stdin = [], inputs = [] }: Step): string {
  const files = [...operands.slice(1), ...inputs].flatMap(file =>
    directories.map(directory => readSmallFile(absolutePath(file, directory)) ?? ''),
  );
  return [...stdin, ...files].join('\n');
}

const isThere = (path: string, directories: string[]): boolean =>
  directories.some(directory => {
    const absolute = absolutePath(path, directory);
    // A file that is gone can be brought back; its folder tells it from a branch.
    return existsSync(absolute) || (path.includes('/') && existsSync(dirname(absolute)));
  });

function gitWrites(step: Step): string[] {
  const { operands, flags, args = [], directories = [NOWHERE] } = step;
  const [sub = '', ...rest] = operands;
  const ended = args.indexOf('--');
  switch (sub) {
    case 'checkout':
      if (ended !== -1) return args.slice(ended + 1);
      return ['b', 'B', 'orphan'].some(flag => flags.has(flag))
        ? []
        : rest.filter(path => isThere(path, directories));
    case 'restore':
      return flags.has('staged') && !flags.has('worktree') ? [] : rest;
    case 'mv':
      return rest;
    case 'apply': {
      const folders = optionValues(args, '', 'directory');
      const files = patchedFiles(patchText(step));
      return folders.length > 0 ? folders : files;
    }
    default:
      return [];
  }
}

/** Files `sed` is told to write with `w`, on its own or behind a replacement. */
const sedWrites = (args: string[]): string[] =>
  args.flatMap(script =>
    [...script.matchAll(/(?:^|[;{}\n/\d$|#,]|\/[gpIiMm\d]*)\s*w\s+([^\n;}]+)/g)].map(match =>
      match[1]!.trim(),
    ),
  );

/** What a filter works on: its operands without its script, and without the suffix of `sed -i ''`. */
export function filteredFiles({ program = '', operands, args = [], flags }: Step): string[] {
  const scripts = optionValues(args, program === 'sed' ? 'e' : 'eE', 'expression');
  if (scripts.length > 0) return operands.filter(operand => !scripts.includes(operand));
  if (program !== 'sed' || flags.has('f') || flags.has('file')) return operands;
  return operands.slice(operands.findIndex(operand => operand !== '') + 1);
}

/** Files a copy writes. A move changes the file it takes away as well. */
function copies({ program, operands, args = [] }: Step): string[] {
  const [folder] = optionValues(args, 't', 'target-directory');
  // The files in a remote place are none of the ones here.
  const isHere = (path: string): boolean => !/^[\w.@-]{2,}:/.test(path);
  const sources = folder === undefined ? operands.slice(0, -1) : operands;
  const target = folder ?? operands.at(-1);
  if (target === undefined || sources.length === 0 || !isHere(target)) return [];
  const intoFolder = folder !== undefined || sources.length > 1 || /(?:^|\/)\.{0,2}$/.test(target);
  // `rsync dist/ to/` copies what is in the folder and not the folder.
  const named = sources.filter(source => program !== 'rsync' || !source.endsWith('/'));
  const written = intoFolder ? named.map(source => `${target}/${basename(source)}`) : [];
  return [target, ...written, ...(program === 'mv' ? sources : [])];
}

export interface FilesWritten {
  paths: string[];
  /** Whether the program is known to write them. */
  sure: boolean;
}

/** The files a command writes besides those its redirects name. */
export function filesWritten(step: Step, isFamiliar: boolean, runsScript: boolean): FilesWritten {
  const { program = '', operands, flags, args = [] } = step;
  const [, short = '', long = ''] =
    OUTPUT_OPTIONS.find(([programs]) => programs.test(program)) ?? [];
  const outputs = optionValues(args, short, `${OUTPUT_NAMES} ${long}`.trim()).filter(
    path => !/^(?:-|)$/.test(path) && path !== '/dev/null',
  );
  const sure = (...paths: string[]): FilesWritten => ({
    paths: [...outputs, ...paths],
    sure: true,
  });
  if (COPIERS.has(program)) return sure(...copies(step));
  if (/^(?:tee|truncate|touch|sponge)$/.test(program) || EDITORS.has(program)) {
    return sure(...operands);
  }
  if (program === 'uniq' || program === 'xxd') return sure(...operands.slice(1, 2));
  if (program === 'dd') return sure(...operands.flatMap(arg => /^of=(.+)/.exec(arg)?.[1] ?? []));
  if (program === 'curl' || /^wget2?$/.test(program)) return sure(...downloads(step));
  if (/^(?:g|bsd)?tar$/.test(program)) {
    const given = tarArguments(args);
    const [mode = ''] = given;
    if (/^-[A-Za-z]*x/.test(mode) || flags.has('extract') || flags.has('x')) {
      return sure(...optionValues(given, 'C', 'directory').slice(0, 1), '.');
    }
    return sure(...optionValues(given, 'f', 'file'));
  }
  if (program === 'zip') return sure(...operands.slice(0, 1));
  if (program === 'unzip') {
    const looks = ['l', 't', 'p', 'v', 'z', 'Z'].some(flag => flags.has(flag));
    return looks ? { paths: [], sure: true } : sure(...(outputs.length > 0 ? [] : ['.']));
  }
  if (program === 'git') return sure(...gitWrites(step));
  if (program === 'patch') {
    const files = operands.length > 0 ? operands.slice(0, 1) : patchedFiles(patchText(step));
    return sure(...files);
  }
  if (program === 'sed') return sure(...sedWrites(args));
  const edits = FILTERS.has(program) ? operands.slice(1) : operands;
  if (program === 'gawk' && optionValues(args, 'i', 'include').includes('inplace')) {
    return sure(...edits);
  }
  if (PACKERS.has(program)) return sure(...(hasAny(flags, ONLY_CHECKS) ? [] : operands));
  const formats =
    hasAny(flags, IN_PLACE) ||
    (FORMATS_ON_REQUEST.has(program) && ['w', 'i'].some(flag => flags.has(flag))) ||
    (FORMATTERS.has(program) && !hasAny(flags, ONLY_CHECKS)) ||
    (/^(?:ruff|dprint|deno|terraform)$/.test(program) &&
      /^(?:format|fmt)$/.test(operands[0] ?? '') &&
      !hasAny(flags, ONLY_CHECKS));
  if (formats) return sure(...edits);
  if (outputs.length > 0) return sure();
  if (isFamiliar || step.wraps || OPERAND_PROGRAMS.has(program) || LEAVES_OPERANDS.has(program)) {
    return { paths: [], sure: true };
  }
  // The script an interpreter is given is run; what follows is up to the script.
  const given = runsScript ? operands.slice(1) : operands;
  return { paths: given.filter(path => !path.includes(UNKNOWN)), sure: false };
}

export interface FilesRemoved {
  paths: string[];
  sure: boolean;
}

/** Files that go away with what a command is there for: `rsync --delete`, `git stash -u`. */
export function filesRemoved({ program = '', operands, flags, args = [] }: Step): FilesRemoved {
  const none = { paths: [], sure: true };
  if (program === 'rsync') {
    const isDeleting = [...flags].some(flag => /^del(?:ete)?(?:-|$)/.test(flag));
    const paths = [
      ...(isDeleting ? operands.slice(-1) : []),
      ...(flags.has('remove-source-files') ? operands.slice(0, -1) : []),
    ];
    return { paths, sure: true };
  }
  if (/^(?:g|bsd)?tar$/.test(program) && flags.has('remove-files')) {
    return { paths: operands, sure: true };
  }
  if (program === 'zip' && (flags.has('m') || flags.has('move'))) {
    return { paths: operands.slice(1), sure: true };
  }
  if (program === 'shred' && ['u', 'remove'].some(flag => flags.has(flag))) {
    return { paths: operands, sure: true };
  }
  if (program === 'git' && operands[0] === 'stash' && /^(?:|push|save)$/.test(operands[1] ?? '')) {
    // Into the stash go the files git does not know, whichever those are.
    const takesAll = args.some(arg => /^-[A-Za-z]*[ua]|^--(?:include-untracked|all)$/.test(arg));
    return takesAll ? { paths: ['.'], sure: false } : none;
  }
  return none;
}

export const DATABASES = words('sqlite3 sqlite duckdb litecli');

/** The quoted texts in SQL, and what its dot commands are given. */
const textsIn = (sql: string[]): string[] =>
  sql.flatMap(text => [
    ...[...text.matchAll(/'([^']+)'|"([^"]+)"/g)].map(match => (match[1] ?? match[2])!),
    ...[...text.matchAll(/^\s*\.\w+\s+(.+)$/gm)].flatMap(match => match[1]!.split(/\s+/)),
  ]);

export type ReadSide = Pick<Step, 'paths' | 'reads' | 'trees'>;

/** Files that options hand to a program which sends or shows them. */
function filesInOptions({ program = '', args = [], operands }: Step, runsCode: boolean): string[] {
  if (/^(?:curl|http|https|xh)$/.test(program)) {
    const sent = args.flatMap(arg => /^(?:-\w)?(?:[^@\s]*=)?@(.+)$/.exec(arg)?.[1] ?? []);
    return [
      ...sent.map(path => path.replace(/;.*$/, '')),
      ...optionValues(args, program === 'curl' ? 'TK' : '', 'upload-file config'),
    ];
  }
  if (/^wget2?$/.test(program)) return optionValues(args, 'i', 'post-file body-file input-file');
  // The text of a commit or an issue can be the content of a file.
  if (/^(?:gh|glab)$/.test(program) || /^(?:commit|tag|merge|notes)$/.test(operands[0] ?? '')) {
    const texts = optionValues(args, 'F', 'file body-file notes-file');
    return texts.map(value => value.replace(/^[^=]*=@/, ''));
  }
  // A server that takes its settings from the file shows them to nobody.
  const showsSettings =
    program === 'node'
      ? runsCode
      : /^(?:docker|podman)$/.test(program) &&
        operands.some(word => /^(?:env|printenv|export|set|(?:ba|z|da|a)?sh)$/.test(word));
  return showsSettings ? optionValues(args, '', 'env-file') : [];
}

/** A search through whole folders, with the names it is told to keep to or leave out. */
function searchedTrees({ program = '', args = [] }: Step, folders: string[]): ReadSide {
  const only =
    program === 'rg' || program === 'git'
      ? optionValues(args, 'g', 'glob iglob')
      : optionValues(args, '', 'include');
  const except = optionValues(args, '', 'exclude exclude-dir ignore-dir');
  const negated = only.filter(name => name.startsWith('!')).map(name => name.slice(1));
  return {
    paths: folders,
    reads: 'yes',
    trees: {
      folders: folders.length > 0 ? folders : ['.'],
      only: only.filter(name => !name.startsWith('!')),
      except: [...except, ...negated],
    },
  };
}

/** Whether a search goes into hidden files as well, which `.env` is. */
function searchesHidden({ program = '', args = [], operands, flags }: Step): boolean {
  if (program === 'git') return flags.has('no-index') || flags.has('untracked');
  if (/^(?:rg|ag|ack)$/.test(program)) {
    // rg wants `-uu` before it opens hidden files, the others a single `-u`.
    const letters = args.filter(arg => /^-[A-Za-z]/.test(arg)).join('');
    const times =
      letters.split('u').length - 1 + args.filter(arg => arg === '--unrestricted').length;
    return (
      flags.has('hidden') ||
      args.some(arg => /^-[A-Za-z]*\./.test(arg)) ||
      times > (program === 'rg' ? 1 : 0)
    );
  }
  return flags.has('recursive') && SEARCHERS.has(program) && operands.length > 0;
}

/** The files whose content a command shows, copies or hands on. */
export function filesRead(step: Step, takesSubcommand: boolean): ReadSide | undefined {
  const { program = '', operands, flags, args = [] } = step;
  if (program === 'xargs') {
    const lists = optionValues(args, 'a', 'arg-file');
    return lists.length > 0 ? { paths: lists, reads: 'yes' } : undefined;
  }
  if (NAMES_ONLY.has(program) || step.wraps || step.unread !== undefined) return undefined;
  if (program === 'git') {
    const messages = filesInOptions(step, false);
    if (messages.length > 0) return { paths: messages, reads: 'yes' };
    if (!GIT_READS.has(operands[0] ?? '')) return undefined;
    if (operands[0] === 'grep' && searchesHidden(step)) return searchedTrees(step, []);
    // `git show HEAD:.env`
    const paths = operands.slice(1).flatMap(arg => [arg, arg.slice(arg.indexOf(':') + 1)]);
    return { paths, reads: 'yes' };
  }
  if (program === 'sed') return { paths: filteredFiles(step), reads: 'yes' };
  if (SEARCHERS.has(program) || FILTERS.has(program)) {
    const scripted = ['e', 'force', 'expression', 'file', 'regexp', 'files'].some(flag =>
      flags.has(flag),
    );
    const files = operands.slice(scripted ? 0 : 1);
    return searchesHidden(step) ? searchedTrees(step, files) : { paths: files, reads: 'yes' };
  }
  const inOptions = filesInOptions(step, step.code !== undefined);
  // Under another name a file is no longer the one the rule is about.
  if (COPIERS.has(program)) {
    const folder = optionValues(args, 't', 'target-directory').length > 0;
    return {
      paths: folder ? operands : operands.slice(0, -1),
      reads: program === 'mv' ? 'maybe' : 'yes',
    };
  }
  if (program === 'dd') {
    return { paths: operands.flatMap(arg => /^if=(.+)/.exec(arg)?.[1] ?? []), reads: 'yes' };
  }
  if (program === 'tee') return undefined;
  if (READERS.has(program)) return { paths: operands, reads: 'yes' };
  if (inOptions.length > 0) return { paths: [...inOptions, ...operands], reads: 'maybe' };
  if (DATABASES.has(program)) {
    return { paths: [...operands, ...textsIn([...args, ...(step.stdin ?? [])])], reads: 'maybe' };
  }
  if (/^(?:ba|z|da|k|mk|a)?sh$/.test(program)) return { paths: operands, reads: 'maybe' };
  // Any other program may do as it likes with a file it is given. Of an
  // interpreter's operands the first is its script, which it does not show.
  const goesThrough = /^(?:perl|ruby)$/.test(program) && ['n', 'p'].some(flag => flags.has(flag));
  const from = goesThrough || step.code !== undefined || !takesSubcommand ? 0 : 1;
  const files = step.code === undefined ? operands.slice(from) : filteredFiles(step);
  return { paths: files, reads: 'maybe' };
}
