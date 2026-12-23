/**
 * What an action does, reduced to the steps a written rule can name.
 *
 * A shell command is taken apart until every program it starts stands on its
 * own: behind `sudo` or `npx`, inside `bash -c`, in a substitution, in a file
 * it sources. Where that ends in something this cannot read, such as code that
 * arrives through a pipe, the step says so instead of passing for harmless.
 */

import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { absolutePath, NOWHERE, readSmallFile, UNKNOWN } from './action-path.js';
import {
  readCommand,
  type Budget,
  type CommandWord,
  type ReadCommand,
  type ReaderStart,
  type Variables,
} from './command-reader.js';
import { canStartPrograms, localModules } from './inline-code.js';
import { projectNamespace } from './project.js';
import { redact } from './redact.js';
import {
  PIPE_FILE,
  profileShellCommand,
  shellCommandSegments,
  showSigns,
} from './shell-command.js';
import { EDIT_TOOLS, mcpReadingVerb } from './tool-names.js';

export interface RuleAction {
  tool?: string;
  /** A shell command, or a description from a caller that has no command. */
  action: string;
  /** The command in full, when `action` is a summary of it. */
  command?: string;
  files?: string[];
  cwd?: string;
}

export interface OperationName {
  parts: string[];
  /** Someone's own name for a task, such as `deploy:prod`, not a tool's subcommand. */
  script?: boolean;
}

/** One simple command, edit, or described operation, reduced to what a rule can name. */
export interface Step {
  program?: string;
  /** The program as written, when it is given by its path. */
  programPath?: string;
  /** Names of the operation: a subcommand, a script, an MCP tool. */
  operations: OperationName[];
  operands: string[];
  /** How many leading operands are written out and no unfamiliar option could have taken. */
  sureOperands: number;
  flags: Set<string>;
  paths: string[];
  /** Words that hold for the whole step, such as "file" for an edit. */
  implied: Set<string>;
  /** Directories its relative paths may start from. */
  directories?: string[];
  /** Variables set when it runs. */
  variables?: Variables;
  /** A description, whose every word may name the operation. */
  prose?: boolean;
  /** A program that only starts the next step, such as `sudo` or `npx`. */
  wraps?: boolean;
  /** Read back from a record that left some of its arguments out. */
  partial?: boolean;
  /** Files read or written on the side by a shell command: a redirect, a copy. */
  incidental?: boolean;
  /** The verb that makes an MCP call a look at something, as in `get_deployment`. */
  looks?: string;
  /** What it runs could not be read; the text of it, as far as there is one. */
  unread?: string;
  /** Code it was handed. It starts no program, but may work on files. */
  code?: string;
  /** Words the running shell fills in, any of which may turn out to be an option. */
  loose?: string[];
  /** The name of its operation is not written out: `git $CMD`. */
  openName?: boolean;
  /** It shows what is in `paths`, or might. */
  reads?: 'yes' | 'maybe';
  /** Folders it searches through, and the names it leaves out. */
  trees?: { folders: string[]; except: string[] };
  /** It removes `paths` with everything below them. */
  removes?: boolean;
  /** It stands in a file the command sources, not in the command. */
  sourced?: boolean;
}

const MAX_OPERATIONS = 24;
const MAX_OPERATION_CHARS = 160;
// Stands for what a record leaves out of a command.
const OMITTED = '…';
const RECORDED_FLAG = /^\w[\w-]+$/;

export const words = (value: string): Set<string> => new Set(value.split(' '));

export const SHELL_TOOLS = words(
  'bash shell sh zsh powershell pwsh terminal monitor exec_command local_shell unified_exec',
);

// Program names that are not also everyday English words, so a rule can name
// them bare. The others count only in backticks or after "run".
export const PROGRAMS = words(
  'git gh npm npx pnpm pnpx yarn bunx deno python python3 pip pip3 uv uvx poetry pipenv pytest ' +
    'vitest jest tsc eslint prettier cargo rustup docker docker-compose podman kubectl helm ' +
    'terraform tofu pulumi ansible-playbook aws gcloud vercel netlify wrangler flyctl heroku ' +
    'firebase supabase rm rmdir mv cp chmod chown curl wget ssh scp rsync sudo sed awk psql ' +
    'mysql sqlite3 redis-cli mongosh brew apt apt-get dnf yum systemctl launchctl crontab dd ' +
    'mkfs xcodebuild gradle mvn dotnet rake twine killall pkill ls cat grep mkdir echo',
);
export const AMBIGUOUS_PROGRAMS = words(
  'node bun go make swift ruby perl bash sh zsh composer bundle rails nx turbo lerna prisma',
);
const SHELLS = words('bash sh zsh dash ksh mksh ash fish csh tcsh pwsh powershell');
const WRAPPERS = words(
  'sudo doas env time timeout gtimeout nice nohup command builtin exec xargs caffeinate setsid ' +
    'stdbuf ionice noglob nocorrect coproc arch flock chroot taskset busybox',
);
// Wrappers whose first operand is their own: a limit, a lock file, a directory.
const WRAPPERS_WITH_OPERAND = words('timeout gtimeout flock chroot taskset');
// Wrappers that change what the command does. A rule that spells one out means
// it, where `env` or `npx` is only one of several ways to run the same thing.
export const MODIFIERS = words('sudo doas xargs nohup nice caffeinate timeout gtimeout');
const PACKAGE_MANAGERS = words('npm pnpm yarn bun');
const INTERPRETERS = new Set([
  ...SHELLS,
  ...words('node bun deno python python3 ruby perl php tsx ts-node'),
]);
const TARGET_RUNNERS = words('make just task rake gradle gradlew nx turbo');
// Every operand of these is a target of its own: `make lint test` runs both.
const MULTI_TARGET = words('make gradle gradlew turbo');
export const TWO_LEVEL = words('gh aws gcloud az docker-compose');
// Their first operand is a subcommand or a script. Elsewhere it is as likely
// a host, a database or a password, so it is never written to the event log.
const SUBCOMMAND_PROGRAMS = new Set([
  ...PACKAGE_MANAGERS,
  ...INTERPRETERS,
  ...TARGET_RUNNERS,
  ...TWO_LEVEL,
  ...words(
    'git go cargo rustup dotnet swift mix pip pip3 uv poetry pipenv composer bundle rails gem ' +
      'docker podman kubectl helm terraform tofu pulumi vercel netlify wrangler flyctl fly ' +
      'heroku firebase supabase serverless vault brew apt apt-get dnf yum systemctl launchctl ' +
      'lerna prisma xcodebuild mvn twine',
  ),
]);
const SEARCH_VALUES = '-A -B -C -m -e -f -d -D -g -t -T -j -M --max-count --context';
// Options that take the next word, which would otherwise read as the operation.
const VALUE_OPTIONS: Record<string, Set<string>> = {
  git: words('-C -c --git-dir --work-tree'),
  npm: words('-C --prefix -w --workspace --registry --userconfig --loglevel --otp --tag --access'),
  pnpm: words('-C --dir --prefix -F --filter --filter-prod'),
  yarn: words('--cwd'),
  bun: words('--cwd -F --filter'),
  npx: words('-p --package'),
  node: words('-r --require --import --loader --env-file'),
  python: words('-W -X'),
  python3: words('-W -X'),
  make: words('-C --directory -f --file'),
  go: words('-C'),
  cargo: words('--manifest-path -p --package'),
  docker: words('--context -H --host -c'),
  'docker compose': words('-f --file -p --project-name --env-file --profile'),
  kubectl: words('-n --namespace --context --cluster --kubeconfig'),
  helm: words('-n --namespace --kube-context'),
  aws: words('--profile --region --output'),
  gcloud: words('--project --account --configuration'),
  gh: words('-R --repo'),
  sudo: words('-u --user -g --group -h --host -p --prompt -C -r -t -T -U -D -R'),
  doas: words('-u -C'),
  timeout: words('-k --kill-after -s --signal'),
  gtimeout: words('-k --kill-after -s --signal'),
  env: words('-u --unset -C --chdir'),
  nice: words('-n --adjustment'),
  time: words('-o --output -f --format'),
  exec: words('-a'),
  stdbuf: words('-i -o -e --input --output --error'),
  ionice: words('-c -n -p --class --classdata'),
  caffeinate: words('-t -w'),
  flock: words('-w --timeout -E'),
  arch: words('-arch -e -d'),
  xargs: words('-I -J -n -P -L -s -d -E -a --arg-file --delimiter --max-args --max-procs'),
  ssh: words('-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w'),
  grep: words(SEARCH_VALUES),
  egrep: words(SEARCH_VALUES),
  fgrep: words(SEARCH_VALUES),
  rg: words(`${SEARCH_VALUES} -r --glob --type`),
  head: words('-n -c'),
  tail: words('-n -c'),
};
// Options known to take no value, so the operand after one is still an operand.
const SWITCHES = words(
  '-s --silent -q --quiet -v --verbose -y --yes -r --recursive -ws --workspaces --if-present ' +
    '--include-workspace-root --workspace-root --no-pager --offline --test --',
);
// Installing something new with one of these adds a dependency.
const INSTALLERS = words(
  'npm pnpm yarn bun pip pip3 uv poetry pipenv cargo composer bundle deno gem go',
);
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
  'ls ll rm rmdir unlink trash mkdir touch chmod chown chgrp ln stat file test [ [[ basename ' +
    'dirname realpath readlink echo printf cd pushd popd which type hash command export set ' +
    'unset find tree du df kill pkill killall for select case function done fi man help',
);
const GIT_READS = words('show diff log blame annotate grep cat-file difftool archive');
// Their operands are data, so a name found there is not what they do.
const OPERAND_PROGRAMS = new Set([
  ...READERS,
  ...SEARCHERS,
  ...FILTERS,
  ...NAMES_ONLY,
  ...words('cp mv tar zip unzip curl wget ssh scp rsync truncate install'),
]);
// Text among their arguments is text, whatever command it looks like.
const TAKES_TEXT = new Set([
  ...OPERAND_PROGRAMS,
  ...words('git gh psql mysql sqlite3 vitest jest audrey say'),
]);
// These run the text they are given.
const RUNS_TEXT = words(
  'su runuser watch parallel tmux screen script expect unbuffer entr nodemon concurrently ' +
    'hyperfine watchexec onchange run-s run-p wsl vagrant',
);
const TEXT_TO_RUN = words('-c -x --command --exec --call --run --cmd');

const DELETE_PROGRAMS = words('rm rmdir unlink trash');
export const EDIT_VERBS =
  'edit modify change touch write overwrite update alter rewrite patch'.split(' ');
const READ_VERBS = 'read open view look see inspect show print display dump expose'.split(' ');
// Words that name an operation wherever they stand, so writing one down says
// nothing else about the command.
export const OPERATION_WORDS = words(
  'push commit deploy publish release delete drop destroy merge rebase reset install uninstall ' +
    'create add upgrade move rename kill stop restart start migrate rotate sign test build lint ' +
    'format typecheck tag amend squash force clean send post upload checkout switch revert',
);

const SYNONYMS: Record<string, string> = {
  prod: 'production',
  db: 'database',
  dev: 'development',
  remove: 'delete',
  erase: 'delete',
  del: 'delete',
  fmt: 'format',
  formatter: 'format',
  prettier: 'format',
  linter: 'lint',
  eslint: 'lint',
  ruff: 'lint',
  clippy: 'lint',
  vitest: 'test',
  jest: 'test',
  pytest: 'test',
  unittest: 'test',
  mocha: 'test',
  rspec: 'test',
  phpunit: 'test',
  ctest: 'test',
  tox: 'test',
  nox: 'test',
  tsc: 'typecheck',
  mypy: 'typecheck',
  pyright: 'typecheck',
};

/** Strips the common endings, so "deployment", "deploys" and "deploying" are one word. */
function baseForm(word: string): string {
  const lower = word.toLowerCase();
  const suffix = /(?:ments?|ions?|ings?|ied|ies|ed|es|s|e)$/.exec(lower);
  let base = lower;
  if (suffix && suffix.index >= 3) {
    base = lower.slice(0, suffix.index) + (suffix[0].startsWith('ie') ? 'y' : '');
  }
  return base.replace(/([a-z])\1$/, '$1').replace(/(...)at$/, '$1');
}

const SYNONYM_FORMS = new Map(
  Object.entries(SYNONYMS).map(([word, meaning]) => [baseForm(word), baseForm(meaning)]),
);

export function stem(word: string): string {
  const base = baseForm(word);
  return SYNONYM_FORMS.get(base) ?? base;
}

export const stems = (value: Iterable<string>): Set<string> => new Set([...value].map(stem));
export const EDIT_STEMS = EDIT_VERBS.map(stem);
export const READ_STEMS = stems(READ_VERBS);
const PACKAGE_STEMS = ['package', 'dependency', 'library', 'module'].map(stem);
const FILE_STEMS = ['file', 'code', 'folder', 'directory', 'dir'].map(stem);
const CONTENT_STEMS = [...FILE_STEMS, ...['content', 'value'].map(stem)];

/** Two words that name one thing are read as one, in rules and in names alike. */
export function joinCompounds(text: string): string {
  return text
    .replace(/\bpull[-_ ]requests?\b|\bPRs\b/gi, 'pr')
    .replace(/\b(?:open|raise|raising)(?:ing)?((?: (?:a|the|any|new))* pr)\b/gi, 'create$1')
    .replace(/\btype[-_ ]check(ing|s)?\b/gi, 'typecheck');
}

/** `deleteCustomer-data.js` -> delete, customer, data. */
export function nameParts(name: string): string[] {
  return joinCompounds(name)
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(stem);
}

export function programName(token: string): string {
  return (token.split(/[\\/]/).pop() ?? token)
    .replace(/\.(?:exe|cmd|bat|com)$/i, '')
    .replace(/^(python|pip)3\.\d+$/i, '$13')
    .replace(/^(ruby|perl|php|node)-?\d[\d.]*$/i, '$1')
    .toLowerCase();
}

/**
 * `--force=x` -> force; `-rf` -> recursive, force. Any other single-dash word
 * keeps its dash: it may be a flag with its value attached, as in `-pSECRET`.
 */
export function flagNames(token: string): string[] {
  if (token.startsWith('--')) {
    const name = token.slice(2).split('=')[0]!.toLowerCase();
    return name ? [name] : [];
  }
  const cluster = /^-([A-Za-z]{1,4})(?=$|[^A-Za-z-])/.exec(token)?.[1];
  if (!cluster) return token.length > 1 ? [token.toLowerCase()] : [];
  return [...cluster].map(letter =>
    letter === 'f' ? 'force' : letter === 'r' || letter === 'R' ? 'recursive' : letter,
  );
}

const MESSAGE_FLAGS = words('-m -am --message -t --title -b --body --notes -F --file --reason');
const ASSIGNMENT = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=([^]*)$/;
const KEYWORD = /^(?:!|if|then|else|elif|while|until|do)$/;

/**
 * Whether the shell works out the name of the program only when it runs. The
 * folder it stands in may stay open: `"$TOOLS/git"` is git.
 */
function isBuilt({ text, open }: CommandWord): boolean {
  if (/^\[{1,2}$/.test(text)) return false;
  const name = open ? text : text.split(/[\\/]/).at(-1)!;
  return name.includes(UNKNOWN) || /[$`*?{}[]/.test(name) || text.startsWith('=');
}

/** Where a command stands: what surrounds it and what feeds it. */
interface Site {
  directories: string[];
  variables: Variables;
  /** Text a heredoc or `<<<` gives it. */
  stdin: string[];
  inputs: string[];
  piped: boolean;
  /** What the command in front of a pipe prints, when that is known. */
  feed?: string;
  /** Something around it is given input, which it may be the one to read. */
  fed?: boolean;
  /** Files this action wrote before it, with what it put in them. */
  scripts: Map<string, string>;
  /** Nothing before it in this action may have written a file. */
  settled: boolean;
  /** Virtual environments this action created before it. */
  environments: string[];
  budget?: Budget;
  /** Reads a command inside this one. */
  read(command: string, start?: StepsStart): Step[];
}

interface StepsStart extends ReaderStart {
  settled?: boolean;
  fed?: boolean;
  scripts?: Map<string, string>;
}

const site = (read: Site['read'], command: Partial<ReadCommand> = {}): Site => ({
  directories: [NOWHERE],
  variables: new Map(),
  stdin: [],
  inputs: [],
  piped: false,
  settled: false,
  environments: [],
  scripts: new Map(),
  ...command,
  read,
});

/** Drops the options a program takes before its first operand, with their values. */
function skipOptions(program: string, args: CommandWord[]): CommandWord[] {
  let rest = args;
  while (rest[0]?.text.startsWith('-')) {
    rest = rest.slice(VALUE_OPTIONS[program]?.has(rest[0].text) ? 2 : 1);
  }
  return rest;
}

function emptyStep(): Step {
  return {
    operations: [],
    operands: [],
    sureOperands: 0,
    flags: new Set(),
    paths: [],
    implied: new Set(),
  };
}

const unreadStep = (text: string): Step => ({ ...emptyStep(), unread: text });

/** The steps of code a shell is given. A part it leaves unknown can add any other. */
function codeSteps(code: string, at: Site, variables = at.variables): Step[] {
  const { directories, budget, settled, scripts } = at;
  const fed = at.fed || at.piped || at.stdin.length > 0 || at.inputs.length > 0;
  const steps = at.read(code, { directories, variables, budget, settled, fed, scripts });
  return code.includes(UNKNOWN) ? [...steps, unreadStep(code)] : steps;
}

const MAX_SCRIPT_BYTES = 64 * 1024;
const OWN_INPUT = /^(?:-|\/dev\/stdin|(?:\/proc\/self|\/dev)\/fd\/0)$/;

/** The steps of a file the shell reads as if its lines were typed here. */
function sourcedSteps(file: string, at: Site): Step[] {
  const input = OWN_INPUT.test(file) ? inputCode(at) : undefined;
  if (input !== undefined) return codeSteps(input, at);
  const [path, ...others] = at.directories.map(directory => absolutePath(file, directory));
  const activates = at.environments.some(folder =>
    [`${folder}/bin/activate`, `${folder}/Scripts/activate`].includes(path!),
  );
  if (at.settled && activates) return [];
  if (at.settled && others.length === 0 && !path!.includes(UNKNOWN)) {
    const script = readSmallFile(path!, MAX_SCRIPT_BYTES);
    if (script !== undefined) {
      return codeSteps(script, at).map(step => ({ ...step, sourced: true }));
    }
  }
  const written = writtenScript(file, at);
  return [unreadStep(`source ${file}`), ...(written ? codeSteps(written, at) : [])];
}

/** What this action put in a file before it runs it. */
function writtenScript(file: string, at: Site): string | undefined {
  if (at.scripts.size === 0) return undefined;
  const texts = at.directories.map(directory => at.scripts.get(absolutePath(file, directory)));
  return texts.find(written => written !== undefined);
}

/** Code on a program's input: a heredoc, a file, or what a pipe brings. */
function inputCode(at: Site): string | undefined {
  if (at.stdin.length > 0) return at.stdin.join('\n');
  return at.piped ? (at.feed ?? UNKNOWN) : undefined;
}

/** The same for a shell or an interpreter, which takes any input for code. */
function codeOnInput(program: string, args: CommandWord[], at: Site): string | undefined {
  const asksOnly = SHELLS.has(program)
    ? /^--(?:version|help)$/
    : /^python/.test(program)
      ? /^(?:-[Vh]|--(?:version|help))$/
      : /^(?:-[vVh]|--(?:version|help|test|check|run|v8-options))$/;
  for (const { text } of args) {
    if (text === '-' || !text.startsWith('-')) break;
    if (asksOnly.test(text)) return undefined;
  }
  return inputCode(at) ?? (at.fed && at.inputs.length === 0 ? UNKNOWN : undefined);
}

interface Handover {
  /** The words it runs as a command of their own. */
  words?: CommandWord[];
  /** Steps of code it runs. */
  steps?: Step[];
  /** It does something itself as well, so it counts as a step of its own. */
  acts?: boolean;
}

/** What a shell runs that is given code, on its command line or its input. */
function shellHandover(program: string, args: CommandWord[], at: Site): Handover | undefined {
  const powershell = /^(?:pwsh|powershell)$/.test(program);
  let takesCode = false;
  let takesInput = false;
  let index = 0;
  for (; index < args.length; index++) {
    const { text } = args[index]!;
    if (text === '--') {
      index += 1;
      break;
    }
    if (text === '-' || !/^[-+]./.test(text)) break;
    if (powershell) {
      if (/^-e(?:nc|c)/i.test(text)) return { steps: [unreadStep(text)], acts: true };
      takesCode ||= /^-c(?:ommand)?$/i.test(text);
      continue;
    }
    if (/^-[a-z]{0,8}$/i.test(text)) {
      takesCode ||= text.includes('c');
      takesInput ||= text.includes('s');
    }
    if (/^(?:[-+][a-z]*o|[-+]O|--rcfile|--init-file)$/.test(text)) index += 1;
  }
  const [operand, ...rest] = args.slice(index).map(arg => arg.text);
  if (takesCode && operand !== undefined) {
    const variables = new Map(at.variables);
    for (const [place, text] of rest.entries()) variables.set(String(place), [text]);
    for (const all of ['@', '*']) variables.set(all, [rest.slice(1).join(' ')]);
    return { steps: codeSteps(operand, at, variables) };
  }
  if (operand !== undefined && !OWN_INPUT.test(operand) && !takesInput) {
    if (operand === PIPE_FILE) return { steps: [unreadStep(PIPE_FILE)], acts: true };
    const script = writtenScript(operand, at);
    return script === undefined ? undefined : { steps: codeSteps(script, at), acts: true };
  }
  const code = codeOnInput(program, args, at);
  if (code !== undefined) return { steps: codeSteps(code, at), acts: true };
  const [file] = at.inputs;
  return file === undefined ? undefined : { steps: sourcedSteps(file, at), acts: true };
}

/** What `bash -c`, `npx`, `uv run`, `eval` and the like hand over to. */
function handover(program: string, args: CommandWord[], at: Site): Handover | undefined {
  const text = args.map(arg => arg.text);
  if (SHELLS.has(program)) return shellHandover(program, args, at);
  if (program === 'eval') return { steps: codeSteps(text.join(' '), at) };
  if (program === 'source' || program === '.') {
    return text[0] === undefined ? undefined : { steps: sourcedSteps(text[0], at), acts: true };
  }
  if (program === 'trap') return { steps: codeSteps(text[0] ?? '', at) };
  if (program === 'alias') {
    const bodies = text.map(definition => ASSIGNMENT.exec(definition)?.[2] ?? '');
    return { steps: bodies.flatMap(body => codeSteps(body, at)) };
  }
  if (program === 'ssh') {
    const remote = skipOptions(program, args).slice(1);
    const elsewhere = { ...at, directories: [NOWHERE] };
    const steps = optionSteps(program, args, at);
    if (remote.length === 0) steps.push(...codeSteps(inputCode(at) ?? '', elsewhere));
    else if (remote.every(({ text }) => /^[\w@%+=:,./-]+$/.test(text))) {
      // Plain words are one command, which reads the input ssh is given.
      steps.push(...commandSteps(remote, elsewhere));
    } else steps.push(...codeSteps(remote.map(arg => arg.text).join(' '), elsewhere));
    return { steps, acts: true };
  }
  if (DECLARES.test(program)) {
    const steps = text.flatMap(word => {
      const [, name, value] = ASSIGNMENT.exec(word) ?? [];
      return name && HOLDS_COMMAND.test(name) ? codeSteps(value!, at) : [];
    });
    return steps.length > 0 ? { steps, acts: true } : undefined;
  }
  if (/^python3?$/.test(program) && text[0] === '-m') return { words: args.slice(1) };
  // The usual stand-in for `timeout` where there is none.
  if (program === 'perl' && text[0] === '-e') {
    const [, limit] = LIMITS_TIME.exec(text[1] ?? '') ?? [];
    if (limit !== undefined) return { words: args.slice(/^\d/.test(limit) ? 2 : 3) };
  }
  if (program === 'find') return { steps: foundSteps(text, at), acts: true };
  if (program === 'git') return { steps: gitSteps(text, at), acts: true };
  let rest = skipOptions(program, args);
  if (!/^(?:npx|bunx|pnpx|uvx)$/.test(program)) {
    const sub = rest[0]?.text ?? '';
    const runs =
      (PACKAGE_MANAGERS.has(program) && /^(?:exec|dlx|x)$/.test(sub)) ||
      (/^(?:uv|poetry|pipenv)$/.test(program) && sub === 'run') ||
      (program === 'bundle' && sub === 'exec');
    if (!runs) return handedText(program, args, at);
    rest = rest.slice(1);
  }
  if (args.some(arg => /^(?:-c|--call)$/.test(arg.text))) return handedText(program, args, at);
  if (rest[0]?.text === '--') rest = rest.slice(1);
  const target = rest[0];
  if (!target) return undefined;
  const version = target.text.lastIndexOf('@');
  const name = version > 0 ? target.text.slice(0, version) : target.text;
  return { words: [{ ...target, text: name }, ...rest.slice(1)] };
}

const LIMITS_TIME =
  /^\s*alarm\s*\(?\s*(\d+|shift(?:\s*\(?@ARGV\)?)?)\s*\)?\s*;\s*exec\s*\(?\s*@ARGV\s*\)?\s*;?\s*$/;

/** What `find` does with the files it finds. */
function foundSteps(args: string[], at: Site): Step[] {
  const search = args.filter(arg => !/^-[HLP]$/.test(arg));
  const start = search.findIndex(arg => /^[-!(]/.test(arg));
  const folders = start === -1 ? search : search.slice(0, start);
  const names = search.filter((_, index) =>
    /^-i?(?:name|path|wholename)$/.test(search[index - 1] ?? ''),
  );
  const found = (folders.length > 0 ? folders : ['.']).flatMap(folder =>
    names.length > 0
      ? names.map(name => `${folder}/**/${name.replace(/^\.?\//, '')}`)
      : [`${folder}/**`],
  );
  const run = (command: string[]): Step[] =>
    commandSteps(
      command.map(text => ({ text })),
      at,
    );
  const steps = search.includes('-delete') ? run(['rm', '-r', ...found]) : [];
  for (const [index, arg] of search.entries()) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(arg)) continue;
    const end = search.findIndex((word, place) => place > index && /^(?:;|\+)$/.test(word));
    const command = search.slice(index + 1, end === -1 ? undefined : end);
    steps.push(
      ...run(
        command.flatMap(word =>
          word.includes('{}') ? found.map(path => word.replaceAll('{}', path)) : [word],
        ),
      ),
    );
  }
  return steps;
}

const DECLARES = /^(?:export|declare|typeset|local|readonly)$/;
// Variables and git settings whose value is a command that something else runs.
const HOLDS_COMMAND =
  /^(?:GIT_(?:SSH_COMMAND|SSH|EDITOR|SEQUENCE_EDITOR|PAGER|EXTERNAL_DIFF|ASKPASS)|EDITOR|VISUAL|PAGER|MANPAGER|BROWSER|LESSOPEN|PROMPT_COMMAND)$/;
const GIT_COMMAND_SETTING =
  /^(alias\.[^=\s]+|core\.(?:sshcommand|pager|editor|askpass|fsmonitor)|sequence\.editor|pager\.[\w-]+|diff\.external|(?:diff|difftool|merge|mergetool|filter)\.[^=\s]+\.(?:command|textconv|cmd|driver|clean|smudge|process)|credential\.(?:[^=\s]+\.)?helper|gpg\.(?:[^=\s]+\.)?program)(?:=([^]*))?$/i;

/** Commands git is told to run: an alias, or one for every commit or submodule. */
function gitSteps(args: string[], at: Site): Step[] {
  return args.flatMap((arg, index) => {
    const [, name, value] = GIT_COMMAND_SETTING.exec(arg) ?? [];
    if (name !== undefined) {
      const command = value ?? args[index + 1] ?? '';
      if (command.startsWith('!')) return codeSteps(command.slice(1), at);
      return codeSteps(/^alias\./i.test(name) ? `git ${command}` : command, at);
    }
    if (/^(?:-x|--exec)$/.test(arg) && args.includes('rebase')) {
      return codeSteps(args[index + 1] ?? '', at);
    }
    if (arg === 'foreach' && args.includes('submodule')) {
      return codeSteps(args.slice(index + 1).join(' '), at);
    }
    if (arg === 'run' && args[index - 1] === 'bisect') {
      return codeSteps(args.slice(index + 1).join(' '), at);
    }
    return [];
  });
}

const startsProgram = (text: string): boolean => {
  const name = programName(text);
  return (
    (PROGRAMS.has(name) || INTERPRETERS.has(name) || WRAPPERS.has(name) || name === 'audrey') &&
    !/\s/.test(text)
  );
};

// Options that take a command to run, by the programs that have them.
const COMMAND_OPTIONS: Array<[programs: RegExp, option: RegExp]> = [
  [
    /^(?:g|bsd)?tar$/,
    /^(?:-I|-F|--(?:checkpoint-action|to-command|use-compress-program|rsh-command|info-script|new-volume-script))$/,
  ],
  [/^rsync$/, /^(?:-e|--rsh|--rsync-path)$/],
  [/^(?:g?split)$/, /^--filter$/],
  [/^g?sort$/, /^--compress-program$/],
  [/^man$/, /^(?:-P|--pager)$/],
  [/^(?:ssh|scp|sftp)$/, /^-o$/],
];

/** Commands a program is given as the value of an option. */
function optionSteps(program: string, args: CommandWord[], at: Site): Step[] {
  const [, option] = COMMAND_OPTIONS.find(([programs]) => programs.test(program)) ?? [];
  if (!option) return [];
  return args.flatMap(({ text }, index) => {
    const [, name, glued] = /^(-[A-Za-z]|--[\w-]+)(?:=([^]*))?$/.exec(text) ?? [];
    if (name === undefined || !option.test(name)) return [];
    const value = glued ?? args[index + 1]?.text ?? '';
    if (name === '-o') {
      const command = /^(?:Proxy|Local|KnownHosts)Command[= ]([^]*)$/i.exec(value)?.[1];
      return command === undefined ? [] : codeSteps(command, at);
    }
    if (name === '--checkpoint-action') {
      return value.startsWith('exec=') ? codeSteps(value.slice(5), at) : [];
    }
    return codeSteps(value, at);
  });
}

const EDITORS = /^(?:vim?|nvim|gvim|mvim|view|ex)$/;
const PAGERS = /^(?:less|more|most)$/;
// Where to go in the file, how to show it, and how to leave.
const EDITOR_MOVES =
  /^[: ]*(?:\d*|\$|[gGF]|\/[^|]*|q(?:a|all)?!?|wq?a?!?|x|set?l?\s+[\w=, ]+|syntax \w+|%?s\/(?!.*\\=)[^|]*)$/;

/**
 * Commands in what a program is told to do, where it has a way out to the
 * shell: `vim -c ':!make'`, `psql -c '\\! make'`, `sqlite3 x '.shell make'`.
 */
function escapeSteps(program: string, args: CommandWord[], at: Site): Step[] {
  const texts = args.map(arg => arg.text);
  if (EDITORS.test(program) || PAGERS.test(program)) {
    return texts.flatMap((text, index) => {
      const told = EDITORS.test(program) && /^(?:-c|--cmd)$/.test(texts[index - 1] ?? '');
      const command = told ? text : /^\+([^]*)$/.exec(text)?.[1];
      if (command === undefined || EDITOR_MOVES.test(command)) return [];
      const [, line] = /^[: ]*(?:silent!? *)?!([^]*)$/.exec(command) ?? [];
      return line === undefined ? [unreadStep(command)] : codeSteps(line, at);
    });
  }
  if (/^(?:emacs|emacsclient)$/.test(program)) {
    return texts
      .filter((_, index) => /^--?e(?:val|xecute)?$/.test(texts[index - 1] ?? ''))
      .map(unreadStep);
  }
  const [, shell, opens] = SHELL_ESCAPES.find(([programs]) => programs.test(program)) ?? [];
  if (!shell || !opens) return [];
  return [...texts, inputCode(at) ?? ''].flatMap(text => [
    ...[...text.matchAll(shell)].flatMap(match => codeSteps(match[1]!, at)),
    ...(opens.test(text) ? [unreadStep(text)] : []),
  ]);
}

const SHELL_ESCAPES: Array<[programs: RegExp, shell: RegExp, opens: RegExp]> = [
  [
    /^psql$/,
    /\\!([^\n]*)/g,
    /\\(?:o|out|g|gx|w|write|copy)\b[^\n]*(?:\||\bprogram\b)|\b(?:from|to)\s+program\b/i,
  ],
  [
    /^(?:mysql|mariadb)$/,
    /(?:\\!|(?:^|[;\n])\s*system\s)([^\n]*)/gi,
    /(?:\\P|(?:^|[;\n])\s*pager)\s/,
  ],
  [
    /^sqlite3?$/,
    /(?:^|\n)\s*\.(?:shell|system)\s([^\n]*)/g,
    /(?:^|\n)\s*\.(?!shell |system )(?:s[hy]\w*|o\w*|import|read|load)\s[^\n]*\||\bedit\s*\(/,
  ],
];

/**
 * A command among the arguments of a program that starts it: `watch 'npm run
 * deploy'`, `script -q out git push`, `docker exec app npm test`.
 */
function handedText(program: string, args: CommandWord[], at: Site): Handover | undefined {
  const told = [...optionSteps(program, args, at), ...escapeSteps(program, args, at)];
  if (told.length > 0) return { steps: told, acts: true };
  if (INTERPRETERS.has(program) || TAKES_TEXT.has(program)) return undefined;
  const inContainer =
    /^(?:docker|podman|kubectl)$/.test(program) &&
    args.some(({ text }) => /^(?:exec|run)$/.test(text));
  const familiar = SUBCOMMAND_PROGRAMS.has(program) || PROGRAMS.has(program);
  const steps: Step[] = [];
  const scheduled = /^(?:at|batch|crontab)$/.test(program) ? inputCode(at) : undefined;
  if (scheduled !== undefined) steps.push(...codeSteps(scheduled, at));
  for (const [index, { text }] of args.entries()) {
    if (/\s/.test(text)) {
      const told = TEXT_TO_RUN.has(args[index - 1]?.text ?? '');
      if (told || RUNS_TEXT.has(program)) steps.push(...codeSteps(text, at));
    } else if (startsProgram(text) && (inContainer || !familiar)) {
      const place = inContainer ? { ...at, directories: [NOWHERE] } : at;
      steps.push(...commandSteps(args.slice(index), place));
      break;
    }
  }
  return steps.length > 0 ? { steps, acts: true } : undefined;
}

/** Turns the words of one simple command into the steps it takes, wrappers first. */
function commandSteps(input: CommandWord[], at: Site): Step[] {
  const steps: Step[] = [];
  let variables = at.variables;
  let { directories } = at;
  let programPath: string | undefined;
  const add = (step: Step): void => {
    steps.push({ directories, variables, ...(programPath ? { programPath } : {}), ...step });
  };
  let rest = [...input];
  for (;;) {
    const head = rest[0];
    if (!head) return steps;
    if (!head.quoted && KEYWORD.test(head.text)) {
      rest = rest.slice(1);
      continue;
    }
    const [, assigned, value] = ASSIGNMENT.exec(head.text) ?? [];
    if (assigned !== undefined) {
      if (HOLDS_COMMAND.test(assigned)) steps.push(...codeSteps(value!, at));
      variables = new Map(variables).set(assigned, [value!]);
      rest = rest.slice(1);
      continue;
    }
    if (isBuilt(head)) {
      add(unreadStep(rest.map(word => word.text).join(' ')));
      return steps;
    }
    const program = programName(head.text);
    programPath = /[\\/]/.test(head.text) ? head.text : undefined;
    const args = rest.slice(1);
    const here = { ...at, variables, directories };
    if (WRAPPERS.has(program)) {
      add({ ...commandStep(program, []), wraps: true });
      // `command -v git` asks where git is and runs nothing.
      if (program === 'command' && /^-[vV]$/.test(args[0]?.text ?? '')) return steps;
      const code = splitString(program, args);
      if (code !== undefined) return [...steps, ...codeSteps(code, here)];
      rest = skipOptions(program, args);
      // `timeout 60 npm test`: the first operand is the limit.
      if (WRAPPERS_WITH_OPERAND.has(program)) rest = rest.slice(1);
      if (program === 'xargs' && rest.length > 0) rest = withInput(args, rest);
      // An option this does not know may have taken the word in front.
      if (rest[0] && rest[1] && !startsProgram(rest[0].text) && startsProgram(rest[1].text)) {
        if (args[0]?.text.startsWith('-')) rest = rest.slice(1);
      }
      continue;
    }
    if (program === 'git' && args[0]?.text === '-C' && args[1]) {
      directories = directories.map(directory => absolutePath(args[1]!.text, directory));
    }
    const script = programPath === undefined ? undefined : writtenScript(programPath, here);
    if (script !== undefined && !/^#!(?!.*\b(?:ba|z|da|k)?sh\b)/.test(script)) {
      add(commandStep(program, args));
      return [...steps, ...codeSteps(script, here)];
    }
    const inner = handover(program, args, { ...here, directories });
    if (inner) {
      if (inner.acts) add(commandStep(program, args));
      else add({ ...commandStep(program, []), wraps: true });
      if (inner.steps) return [...steps, ...inner.steps];
      rest = inner.words!;
      continue;
    }
    const step = commandStep(program, args);
    const code = inlineCode(program, args, here);
    if (code !== undefined) {
      if (canStartPrograms(program, code)) step.unread = code;
      else step.code = code;
      for (const file of localModules(code)) {
        step.operations.push({ parts: nameParts(basename(file)), script: true });
      }
    } else if (program === 'sed' && sedRunsPrograms(args)) {
      step.unread = args.map(arg => arg.text).join(' ');
    }
    add(step);
    return steps;
  }
}

/** `env -S 'git push'` splits the text into a command itself. */
function splitString(program: string, args: CommandWord[]): string | undefined {
  if (program !== 'env') return undefined;
  const index = args.findIndex(({ text }) => /^(?:-[iv0]*S|--split-string(?:=|$))/.test(text));
  if (index === -1) return undefined;
  const glued = args[index]!.text.replace(/^(?:-[iv0]*S|--split-string=?)/, '');
  return [glued, ...args.slice(index + 1).map(arg => arg.text)].join(' ');
}

/** The command `xargs` completes with what it reads. */
function withInput(args: CommandWord[], command: CommandWord[]): CommandWord[] {
  const option = args.findIndex(({ text }) => /^-[IJ]/.test(text));
  const mark = args[option]?.text.slice(2) || args[option + 1]?.text;
  const input = { text: UNKNOWN, filled: true };
  if (option === -1 || !mark) return [...command, input];
  return command.map(word =>
    word.text.includes(mark) ? { ...word, text: word.text.replaceAll(mark, UNKNOWN) } : word,
  );
}

const CODE_OPTION: Array<[programs: RegExp, option: RegExp, glued?: RegExp]> = [
  [/^python3?$/, /^-[A-Za-z]*c$/, /^-c(?=.)/],
  [/^(?:node|nodejs|bun|tsx|ts-node)$/, /^(?:-e|-p|-pe|--eval|--print)$/, /^--(?:eval|print)=/],
  [/^(?:perl|ruby)$/, /^-[\w.]*[eE]$/, /^-[eE](?=.)/],
  [/^php$/, /^-[rBRE]$/, /^-r(?=.)/],
  [/^(?:osascript|lua|luajit|julia|groovy|Rscript|rscript|jshell)$/, /^(?:-e|--eval)$/],
];
const AWK = /^[gmn]?awk$/;

/** The code an interpreter is given on its command line or its input. */
function inlineCode(program: string, args: CommandWord[], at: Site): string | undefined {
  if (program === 'deno' && args[0]?.text === 'eval') {
    return args.slice(1).find(({ text }) => !text.startsWith('-'))?.text;
  }
  if (AWK.test(program)) {
    if (args.some(({ text }) => /^(?:-f|--file)/.test(text))) return undefined;
    return args.find(({ text }, index) => {
      return !text.startsWith('-') && !/^-[Fv]$/.test(args[index - 1]?.text ?? '');
    })?.text;
  }
  const [, option, glued] = CODE_OPTION.find(([programs]) => programs.test(program)) ?? [];
  if (!option) return undefined;
  const code: string[] = [];
  let script = false;
  // Without an option in front that may have taken it.
  let sure = false;
  for (let index = 0; index < args.length; index++) {
    const { text } = args[index]!;
    if (OWN_INPUT.test(text) && code.length === 0 && !sure) return codeOnInput(program, args, at);
    if (text === PIPE_FILE && code.length === 0 && !sure) return UNKNOWN;
    if (option.test(text)) code.push(args[++index]?.text ?? '');
    else if (glued?.test(text)) code.push(text.replace(glued, ''));
    else if (VALUE_OPTIONS[program]?.has(text)) index += 1;
    else if (!text.startsWith('-')) {
      script = true;
      // What follows a script is for the script.
      sure ||= !args[index - 1]?.text.startsWith('-');
      if (code.length === 0 && sure && /[./]/.test(text)) break;
    }
  }
  if (code.length > 0) return code.join('\n');
  return script ? undefined : codeOnInput(program, args, at);
}

const SED_REPLACES =
  /(^|[;{}\n!\d$/IM])\s*s([^\w\s\\])(?:\\[^]|(?!\2)[^\\])*\2(?:\\[^]|(?!\2)[^\\])*\2(\w*)/g;

/** GNU sed's `e` command and `s///e` flag run what they are given. */
function sedRunsPrograms(args: CommandWord[]): boolean {
  const texts = args.map(arg => arg.text);
  const given = texts.flatMap((text, index) => {
    if (/^(?:-[A-Za-z]*e|--expression)$/.test(texts[index - 1] ?? '')) return [text];
    return /^--expression=([^]*)/.exec(text)?.[1] ?? /^-e(.+)/s.exec(text)?.[1] ?? [];
  });
  // Neither the empty suffix of `-i ''` nor the number of `-l 80` is a script.
  const operand = texts.find(text => !text.startsWith('-') && !/^\d*$/.test(text));
  const scripts = given.length > 0 ? given : [operand ?? ''];
  return scripts.some(script => {
    let runs = false;
    const rest = script.replace(SED_REPLACES, (_, before: string, _sign, flags: string) => {
      runs ||= flags.includes('e');
      return before;
    });
    return runs || /(?:^|[;{}\n]|\d|\$|\/)\s*e(?:\s+\S|$)/.test(rest);
  });
}

/** How many operands name the operation: `gh pr create` has two, `git push` one. */
function operationDepth({ program = '', operands }: Pick<Step, 'program' | 'operands'>): number {
  if (OPERAND_PROGRAMS.has(program)) return 0;
  if (MULTI_TARGET.has(program)) return operands.length;
  const nested = TWO_LEVEL.has(program) || /^(?:compose|stack)$/.test(operands[0] ?? '');
  return nested ? 2 : 1;
}

interface Operand {
  text: string;
  /** False where the value is filled in, or follows an option that may have taken it. */
  sure: boolean;
}

function commandStep(program: string, args: CommandWord[]): Step {
  const flags = new Set<string>();
  const values: string[] = [];
  const loose: string[] = [];
  let found: Operand[] = [];
  let sure = true;
  let partial = false;
  let optionsEnded = false;
  // A name with a space in it is still a file, but text anywhere else.
  const takesFiles = OPERAND_PROGRAMS.has(program) && !/^(?:echo|printf)$/.test(program);
  const takesValue = (option: string): boolean =>
    program === 'git' && found.length > 0
      ? false
      : [program, `${program} ${found[0]?.text}`].some(key => VALUE_OPTIONS[key]?.has(option));
  for (let i = 0; i < args.length; i++) {
    const { text, filled } = args[i]!;
    if (text === OMITTED) partial = true;
    else if (takesValue(text)) {
      for (const name of flagNames(text)) flags.add(name);
      values.push(args[++i]?.text ?? '');
    } else if (text !== '-' && text.startsWith('-')) {
      if (/^--dry-run=(?:false|none)$/.test(text)) continue;
      if (text === '--') optionsEnded = true;
      else if (text.includes(UNKNOWN) && !optionsEnded) loose.push(text);
      for (const name of flagNames(text)) flags.add(name);
      if (MESSAGE_FLAGS.has(text)) i++;
      else if (!text.includes('=')) sure &&= SWITCHES.has(text);
      else if (!/\s/.test(text)) values.push(text.split('=').slice(1).join('='));
    } else if (takesFiles || !/\s/.test(text)) {
      found.push({ text, sure: sure && !filled });
      if (text.includes(UNKNOWN) && !optionsEnded) loose.push(text);
    }
  }
  // `cargo +nightly test` picks a toolchain first.
  if (program === 'cargo' && found[0]?.text.startsWith('+')) found = found.slice(1);
  if (PACKAGE_MANAGERS.has(program)) found = packageManagerOperands(found);
  const operands = found.map(operand => operand.text);
  const unsure = found.findIndex(operand => !operand.sure);
  if (program === 'git' && operands[0] === 'push' && operands.some(arg => arg.startsWith('+'))) {
    flags.add('force');
  }

  const names: string[] = [];
  const depth = operationDepth({ program, operands });
  if (INTERPRETERS.has(program)) {
    // After `-e code` the operands are what the code works on, not a script.
    const inline = args.some(({ text }) => /^(?:-[a-z]*[ce]|--eval|--print)$/i.test(text));
    if (operands[0] && !inline) names.push(basename(operands[0]));
  } else if (TARGET_RUNNERS.has(program)) {
    // `make check` is what makefiles call running the tests.
    names.push(...operands.map(name => (program === 'make' && name === 'check' ? 'test' : name)));
  } else {
    names.push(...operands.slice(0, depth).filter(operand => /^[a-z][\w:.-]*$/i.test(operand)));
  }
  if (program === 'node' && flags.has('test')) names.push('test');

  const script =
    PACKAGE_MANAGERS.has(program) || INTERPRETERS.has(program) || TARGET_RUNNERS.has(program);
  const operations: OperationName[] = [
    { parts: nameParts(program), script: true },
    ...names.map(name => ({ parts: nameParts(name), script })),
  ];
  const implied = new Set<string>();
  // Publishing is how most packages are released.
  if (names.some(name => stem(name) === stem('publish')))
    operations.push({ parts: [stem('release')] });
  const deletesRef = program === 'git' && (flags.has('delete') || flags.has('d') || flags.has('D'));
  const deletesFiles =
    DELETE_PROGRAMS.has(program) ||
    (program === 'git' && operands[0] === 'rm' && !flags.has('cached')) ||
    (program === 'git' && operands[0] === 'clean' && !flags.has('n') && !flags.has('dry-run'));
  if (deletesFiles || deletesRef) operations.push({ parts: [stem('delete')] });
  if (deletesFiles) for (const word of FILE_STEMS) implied.add(word);
  if (program === 'git' && operands[0] === 'commit' && flags.has('n')) flags.add('no-verify');
  if ((program === 'sed' || program === 'perl') && [...flags].some(name => /^-?i/.test(name))) {
    for (const verb of EDIT_STEMS) operations.push({ parts: [verb] });
    for (const word of FILE_STEMS) implied.add(word);
  }
  if (operands.some(operand => /^(?:un)?install$|^up(?:date|grade)$/.test(operand))) {
    for (const word of PACKAGE_STEMS) implied.add(word);
  }
  const installs = operands.findIndex(
    operand => /^(?:install|add|require)$/.test(operand) || (program === 'go' && operand === 'get'),
  );
  if (INSTALLERS.has(program) && (installs === 0 || (program === 'uv' && installs === 1))) {
    operations.push({ parts: [stem('install')] });
    for (const word of PACKAGE_STEMS) implied.add(word);
    if (operands.slice(installs + 1).some(isPackageName)) operations.push({ parts: [stem('add')] });
  }
  const openName =
    SUBCOMMAND_PROGRAMS.has(program) &&
    operands.slice(0, depth).some(operand => operand.includes(UNKNOWN));
  return {
    program,
    operations,
    operands,
    sureOperands: unsure === -1 ? operands.length : unsure,
    flags,
    paths: [
      ...operands,
      ...values,
      // Without a path, `git clean` goes through the folder it runs in.
      ...(program === 'git' && operands.join() === 'clean' ? ['.'] : []),
    ],
    implied,
    ...(partial ? { partial } : {}),
    ...(loose.length > 0 ? { loose } : {}),
    ...(openName ? { openName } : {}),
    ...(deletesFiles &&
    (operands[0] === 'clean' || !/^(?:rm|git)$/.test(program) || flags.has('recursive'))
      ? { removes: true }
      : {}),
  };
}

/** `lodash`, not `.`, `./pkg` or `requirements.txt`, which add nothing by name. */
function isPackageName(operand: string): boolean {
  return !/^[./~$]|\.(?:txt|toml|lock|whl|tgz|zip)$/.test(operand);
}

/** `npm run test`, `npm t` and `npm test` are one operation; so are `add` and `install`. */
function packageManagerOperands(operands: Operand[]): Operand[] {
  const [first, ...rest] = operands;
  if (first === undefined) return operands;
  const { text } = first;
  if (/^(?:run|run-script|rum|urn)$/.test(text)) return rest;
  // `yarn workspace web test`, `yarn workspaces foreach run test`.
  if (text === 'workspace') return packageManagerOperands(rest.slice(1));
  if (text === 'workspaces') {
    return rest.slice(rest.findIndex(operand => operand.text === 'run') + 1);
  }
  const named = (...names: string[]) => [...names.map(name => ({ ...first, text: name })), ...rest];
  if (/^(?:t|tst)$/.test(text)) return named('test');
  if (/^(?:i|in|add)$/.test(text)) return named('install');
  if (/^(?:un|uninstall|rm|r|remove)$/.test(text)) return named('uninstall', 'delete');
  return operands;
}

/** Files a copy or `tee` writes. A move changes the file it takes away as well. */
function copiedPaths({ program = '', operands }: Step): string[] {
  if (program === 'tee' || program === 'truncate') return operands;
  if (program === 'dd') return operands.flatMap(arg => /^of=(.+)/.exec(arg)?.[1] ?? []);
  if (!COPIERS.has(program) || operands.length < 2) return [];
  const sources = operands.slice(0, -1);
  const target = operands.at(-1)!;
  const intoFolder = sources.length > 1 || /(?:^|\/)\.{0,2}$/.test(target);
  const written = intoFolder ? sources.map(source => `${target}/${basename(source)}`) : [];
  return [target, ...written, ...(program === 'mv' ? sources : [])];
}

/** The files whose content a command shows, copies or hands on. */
function readSide(step: Step): Pick<Step, 'paths' | 'reads' | 'trees'> | undefined {
  const { program = '', operands, flags } = step;
  if (NAMES_ONLY.has(program) || step.wraps || step.unread !== undefined) return undefined;
  if (program === 'git') {
    if (!GIT_READS.has(operands[0] ?? '')) return undefined;
    // `git show HEAD:.env`
    const paths = operands.slice(1).flatMap(arg => [arg, arg.slice(arg.indexOf(':') + 1)]);
    return { paths, reads: 'yes' };
  }
  if (SEARCHERS.has(program) || FILTERS.has(program)) {
    const scripted = ['e', 'force', 'expression', 'file', 'regexp'].some(flag => flags.has(flag));
    const files = operands.slice(scripted ? 0 : 1);
    const searchesAll = /^rg|^ag|^ack/.test(program)
      ? ['hidden', 'u', 'unrestricted'].some(flag => flags.has(flag))
      : flags.has('recursive') && SEARCHERS.has(program);
    if (!searchesAll) return { paths: files, reads: 'yes' };
    const except = step.paths.slice(operands.length).map(value => value.replace(/^!/, ''));
    return {
      paths: files,
      reads: 'yes',
      trees: { folders: files.length > 0 ? files : ['.'], except },
    };
  }
  // Under another name a file is no longer the one the rule is about.
  if (COPIERS.has(program)) {
    return { paths: operands.slice(0, -1), reads: program === 'mv' ? 'maybe' : 'yes' };
  }
  if (program === 'dd') {
    return { paths: operands.flatMap(arg => /^if=(.+)/.exec(arg)?.[1] ?? []), reads: 'yes' };
  }
  if (program === 'tee') return undefined;
  if (READERS.has(program)) return { paths: operands, reads: 'yes' };
  // Any other program may do as it likes with a file it is given.
  return { paths: operands.slice(SUBCOMMAND_PROGRAMS.has(program) ? 1 : 0), reads: 'maybe' };
}

function readStep(side: Pick<Step, 'paths' | 'reads' | 'trees'>): Step {
  return {
    ...emptyStep(),
    operations: [...READ_STEMS, stem('access')].map(verb => ({ parts: [verb] })),
    implied: new Set(CONTENT_STEMS),
    incidental: true,
    ...side,
  };
}

// Programs after which the files on disk are what they were before.
const LEAVES_FILES = words(
  'cd pushd popd export set unset shopt declare typeset local readonly true false : echo printf ' +
    'test [ [[ ls pwd mkdir which command type hash umask ulimit sleep wait cat head tail grep rg ' +
    'wc date uname env time',
);

/** Folders a command makes into a Python environment, whose scripts are known. */
function environmentsOf({ program, operands, directories = [] }: Step): string[] {
  const args = program === 'uv' && operands[0] === 'venv' ? operands.slice(1) : operands;
  if (!/^(?:venv|virtualenv|uv)$/.test(program ?? '')) return [];
  if (program === 'uv' && operands[0] !== 'venv') return [];
  return (args.length > 0 ? args : ['.venv']).map(path => absolutePath(path, directories[0]));
}

/** What a command prints, when it only repeats text it was given. */
function printed({ words: said, stdin }: ReadCommand): string | undefined {
  const [program, ...args] = said.map(word => word.text);
  if (program === 'cat' && args.length === 0 && stdin.length > 0) return stdin.join('\n');
  if (program !== 'echo' && !(program === 'printf' && args.length === 1)) return undefined;
  const text = args.filter((arg, index) => index > 0 || !/^-[neE]+$/.test(arg)).join(' ');
  const lines = text.replace(/\\n/g, '\n');
  return /[\\%]/.test(lines) ? undefined : lines;
}

const MAX_NESTING = 6;

/** The steps of a command as the shell would run it. */
export function stepsOfCommand(command: string, start: StepsStart = {}, depth = 0): Step[] {
  const commands = depth > MAX_NESTING ? undefined : readCommand(command, start);
  if (!commands) return [unreadStep(command)];
  const nested: Site['read'] = (inner, from) => stepsOfCommand(inner, from, depth + 1);
  let { settled = true } = start;
  const environments: string[] = [];
  const scripts = new Map(start.scripts);
  const fed =
    start.fed ||
    commands.some(({ piped, stdin, inputs }) => piped || stdin.length > 0 || inputs.length > 0);
  return commands.flatMap((read, index) => {
    const before = commands[index - 1];
    const direct = read.piped && before && !before.piped && before.targets.length === 0;
    const feed = direct ? printed(before) : undefined;
    const surroundings = { settled, environments: [...environments], feed, fed, scripts };
    const at = { ...site(nested, read), ...surroundings };
    const steps = commandSteps(read.words, at);
    const own = steps.filter(step => step.program !== undefined);
    const created = own.flatMap(environmentsOf);
    environments.push(...created);
    const [target, ...others] = read.targets;
    const content = target !== undefined && others.length === 0 ? printed(read) : undefined;
    if (content !== undefined) {
      const path = absolutePath(target!, read.directories[0]);
      scripts.set(path, [scripts.get(path), content].filter(Boolean).join('\n'));
    }
    settled &&=
      read.targets.length === 0 &&
      steps.every(step => step.wraps || created.length > 0 || LEAVES_FILES.has(step.program ?? ''));
    return [...steps, ...sideSteps(read, own)];
  });
}

/** The files a simple command reads and writes besides what it is there for. */
function sideSteps(read: ReadCommand, steps: Step[]): Step[] {
  const { targets, inputs, directories, variables } = read;
  const sides: Step[] = [];
  const add = (step: Step, from: Partial<Step>): void => {
    const { directories: place = directories } = from;
    sides.push({ ...step, directories: place, variables, incidental: true });
  };
  if (targets.length > 0) add(editStep(targets, 'write'), {});
  if (inputs.length > 0) add(readStep({ paths: inputs, reads: 'yes' }), {});
  for (const step of steps) {
    const written = copiedPaths(step);
    const moves = step.program === 'mv' ? { removes: true } : {};
    if (written.length > 0) add({ ...editStep(written, 'write'), ...moves }, step);
    const side = readSide(step);
    if (side && (side.paths.length > 0 || side.trees)) add(readStep(side), step);
  }
  return sides;
}

/** The steps of a command as it is written, in a rule or in a record. */
export function writtenSteps(command: string): Step[] {
  const segments = shellCommandSegments(command) ?? [];
  return segments
    .flatMap(({ words: segment, piped }) =>
      commandSteps(
        segment.map(word => ({ ...word, text: showSigns(word.text) })),
        { ...site(writtenSteps), piped, feed: '' },
      ),
    )
    .map(({ unread: _unread, ...step }) => step);
}

function proseStep(text: string): Step {
  const clause = text.split(
    /\b(?:before|after|without|with|because|so that|until|unless)\b|[,;]/i,
  )[0]!;
  const operands = clause.split(/\s+/).filter(Boolean);
  return {
    ...emptyStep(),
    operations: operands.map(operand => ({ parts: nameParts(operand) })),
    operands,
    paths: operands,
    prose: true,
  };
}

function editStep(files: string[], tool: string): Step {
  const verbs = tool === 'write' ? [...EDIT_STEMS, stem('create')] : EDIT_STEMS;
  return {
    ...emptyStep(),
    operations: [...verbs, stem('access')].map(verb => ({ parts: [verb] })),
    paths: files,
    implied: new Set(FILE_STEMS),
  };
}

// The host tools that show a file. The installed hooks do not report them.
export const READING_TOOLS = words('read notebookread grep');

function shellActionSteps(action: RuleAction, text: string): Step[] {
  const tool = action.tool?.toLowerCase() ?? '';
  const start = action.cwd ? { directories: [absolutePath(action.cwd)] } : {};
  const steps = stepsOfCommand(text, start);
  // Callers outside the hooks may name the operation as the tool, or describe
  // the action instead of quoting a command.
  if (tool && !SHELL_TOOLS.has(tool) && tool !== 'guard') steps.push(...writtenSteps(tool));
  const first = programName(action.action.trim().split(/\s+/)[0] ?? '');
  const readsAsProse =
    !PROGRAMS.has(first) &&
    !WRAPPERS.has(first) &&
    !INTERPRETERS.has(first) &&
    !/[|&;<>$`=]|\s--?\w/.test(action.action);
  if (!readsAsProse) return steps;
  // A sentence that starts with "source" or "eval" is not a command.
  const described = SHELL_TOOLS.has(tool)
    ? steps
    : steps.filter(({ unread }) => unread === undefined);
  return [...described, proseStep(action.action)];
}

/**
 * The steps of an action, once for each way it can be read. In a shell an
 * unquoted backslash before a letter vanishes, so `g\it` is git; in a Windows
 * path it separates folders. Which of the two is meant the text does not say.
 */
export function readingsOfAction(action: RuleAction): Step[][] {
  const tool = action.tool?.toLowerCase() ?? '';
  const files = action.files ?? [];
  const text = action.command ?? action.action;
  const directories = [action.cwd ? absolutePath(action.cwd) : NOWHERE];
  const inPlace = (step: Step): Step => ({ ...step, directories });
  if (EDIT_TOOLS.has(tool)) {
    const patched = [...text.matchAll(/\*\*\* (?:(?:Add|Update|Delete) File|Move to): (\S+)/g)];
    return [[inPlace(editStep([...files, ...patched.map(match => match[1]!)], tool))]];
  }
  if (READING_TOOLS.has(tool)) return [[inPlace(readStep({ paths: files, reads: 'yes' }))]];
  const readings = [text];
  const unescaped = text.replace(/\\([\w./:@%+,=-])/g, '$1');
  if (unescaped !== text) readings.push(unescaped);
  if (tool.startsWith('mcp__')) {
    const call = mcpSteps(action, files).map(inPlace);
    if (action.command === undefined) return [call];
    const start = { directories };
    return readings.map(command => [...call, ...stepsOfCommand(command, start)]);
  }
  return readings.map(command => shellActionSteps(action, command));
}

function mcpSteps(action: RuleAction, files: string[]): Step[] {
  const names = action.tool!.split('__').slice(1).map(nameParts);
  const verb = mcpReadingVerb(action.tool!);
  const step: Step = {
    ...proseStep(''),
    operations: names.flat().map(part => ({ parts: [part] })),
    paths: files,
    ...(verb ? { looks: stem(verb) } : {}),
  };
  const writes = !verb && names.at(-1)?.some(part => EDIT_STEMS.includes(part));
  return writes && files.length > 0 ? [step, editStep(files, 'write')] : [step];
}

/**
 * The commands of a shell action, reduced to program, operation and long flag
 * names so a later check can tell whether a rule's prerequisite has been run.
 * An operand is written down only where it has to be the name of an operation:
 * the word after an unfamiliar option, or after a program that takes a host or
 * a password there, is replaced by a mark that something was left out.
 */
export function commandOperations(action: RuleAction): string[] {
  const tool = action.tool?.toLowerCase() ?? '';
  if (EDIT_TOOLS.has(tool) || READING_TOOLS.has(tool) || tool.startsWith('mcp__')) return [];
  const operations = readingsOfAction(action)[0]!.flatMap(step => {
    const { program, operands, sureOperands } = step;
    if (program === undefined || step.sourced || (step.wraps && !MODIFIERS.has(program))) return [];
    const shape = INTERPRETERS.has(program) ? /^[\w.@][\w:./@-]*$/ : /^[a-z][\w:.-]*$/i;
    const named = (operand: string, index: number): boolean =>
      index < operationDepth(step) &&
      (OPERATION_WORDS.has(operand.toLowerCase()) ||
        (index < sureOperands && SUBCOMMAND_PROGRAMS.has(program) && shape.test(operand)));
    const unnamed = operands.findIndex((operand, index) => !named(operand, index));
    const names = unnamed === -1 ? operands : operands.slice(0, unnamed);
    const flags = [...step.flags].filter(name => RECORDED_FLAG.test(name));
    const complete = names.length === step.paths.length && flags.length === step.flags.size;
    const parts = [program, ...(complete ? [] : [OMITTED]), ...names];
    parts.push(...flags.map(name => `--${name}`));
    return [redact(parts.join(' ')).text.slice(0, MAX_OPERATION_CHARS)];
  });
  return [...new Set(operations)].slice(0, MAX_OPERATIONS);
}

/** Whether a flag missing from a recorded command may only have been left out of the record. */
export function mayBeOmitted(step: Step, flag: string): boolean {
  return step.partial === true && !RECORDED_FLAG.test(flag);
}

/** Whether the shell classifier recognises the whole action as read-only. */
export function isReadOnlyShellAction(action: RuleAction): boolean {
  if (!SHELL_TOOLS.has(action.tool?.toLowerCase() ?? '')) return false;
  return profileShellCommand(action.command ?? action.action).readOnly;
}

/** Projects the files of an edit belong to, which need not be where the agent stands. */
export function editedProjects(action: RuleAction): string[] {
  if (!EDIT_TOOLS.has(action.tool?.toLowerCase() ?? '')) return [];
  const directories = readingsOfAction(action)
    .flat()
    .flatMap(step => step.paths)
    .filter(path => action.cwd !== undefined || isAbsolute(path))
    .map(path => {
      // A new file may be the first in its folder, which then has no real path.
      let directory = dirname(resolve(action.cwd ?? '', path));
      while (!existsSync(directory) && dirname(directory) !== directory) {
        directory = dirname(directory);
      }
      return directory;
    });
  return [...new Set([...new Set(directories)].map(projectNamespace))];
}

export { INTERPRETERS, OPERAND_PROGRAMS, SHELLS, TARGET_RUNNERS };
