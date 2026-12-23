/**
 * What an action does, reduced to the steps a written rule can name.
 *
 * A shell command is taken apart until every program it starts stands on its
 * own: behind `sudo` or `npx`, inside `bash -c`, in a substitution, in a file
 * it sources. Where that ends in something this cannot read, such as code that
 * arrives through a pipe, the step says so instead of passing for harmless.
 */

import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { absolutePath, NOWHERE, readSmallFile, UNKNOWN } from './action-path.js';
import {
  filesRead,
  filesRemoved,
  filesWritten,
  filteredFiles,
  OPERAND_PROGRAMS,
  optionValues,
  words,
  type ReadSide,
} from './command-files.js';
import {
  currentBranch,
  readCommand,
  type Budget,
  type CommandWord,
  type ReadCommand,
  type ReaderStart,
  type Variables,
} from './command-reader.js';
import { filesOfCode, type CodeFiles } from './code-files.js';
import { canStartPrograms, localModules } from './inline-code.js';
import { projectNamespace } from './project.js';
import { redact } from './redact.js';
import {
  PIPE_FILE,
  profileShellCommand,
  shellCommandSegments,
  showSigns,
} from './shell-command.js';
import { EDIT_TOOLS, mcpLook } from './tool-names.js';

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
  /** The same for a name with a word in it that is not known, and could be a verb. */
  mayLook?: string;
  /** What it runs could not be read; the text of it, as far as there is one. */
  unread?: string;
  /** Code it was handed. It starts no program, but may work on files. */
  code?: string;
  /** The files that code works on, whether it could be read or not. */
  codeFiles?: CodeFiles;
  /** Words the running shell fills in, any of which may turn out to be an option. */
  loose?: string[];
  /** The name of its operation is not written out: `git $CMD`. */
  openName?: boolean;
  /** It shows what is in `paths`, or might. */
  reads?: 'yes' | 'maybe';
  /** Not known to change `paths`, but it might. */
  writes?: 'maybe';
  /** Folders it searches through, and the names it keeps to or leaves out. */
  trees?: { folders: string[]; only: string[]; except: string[] };
  /** Names it leaves out of what it goes through. */
  except?: string[];
  /** It removes `paths` with everything below them. */
  removes?: boolean;
  /** It stands in a file the command sources, not in the command. */
  sourced?: boolean;
  /** Its arguments as the shell hands them over. */
  args?: string[];
  /** Text and files it is given on its input. */
  stdin?: string[];
  inputs?: string[];
  /** Variables set for it alone, in front of it. */
  prefix?: Map<string, string>;
  /** Its environment holds more than the command shows, or less. */
  openEnvironment?: boolean;
  /** The branch it commits to, or pushes when it names none. */
  branch?: string;
  /** It only shows what would happen, or how it is used. */
  rehearses?: boolean;
  /** Text that reads as a command, handed to a program that may run it. */
  hinted?: boolean;
  /** It stands where the shell does not get to, or not yet: behind `false &&`, in a function. */
  skipped?: boolean;
}

const MAX_OPERATIONS = 24;
const MAX_OPERATION_CHARS = 160;
// Stands for what a record leaves out of a command.
const OMITTED = '…';
const RECORDED_FLAG = /^\w[\w-]+$/;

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

const DELETE_PROGRAMS = words(
  'rm rmdir unlink trash rimraf del-cli srm del erase rd remove-item ri',
);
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

// Programs that take short options in clusters of any length, with the letters
// after which the rest of the word, or the next one, is a value.
const CLUSTERS: Record<string, string> = {
  git: 'mFCctSoGLOUX',
  'git commit': 'mFCctuS',
  'git push': 'o',
  'git tag': 'mFu',
  'git stash': 'm',
  'git checkout': 'bB',
  'git switch': 'cC',
  'git restore': 's',
  'git clean': 'e',
  'git show': 'GLOn',
  'git log': 'GLOn',
  'git diff': 'GLO',
  'git add': '',
  'git rm': '',
  'git mv': '',
  rm: '',
  rmdir: '',
  srm: '',
  rimraf: '',
  cp: 'tS',
  mv: 'tS',
  ln: 'tS',
  install: 'tSmog',
  chmod: '',
  chown: '',
  mkdir: 'm',
  ls: 'ITw',
  grep: 'ABCDdefm',
  egrep: 'ABCDdefm',
  fgrep: 'ABCDdefm',
  tar: 'fCTXbIKHNgF',
  rsync: 'efTBM',
  npm: 'Cw',
  pnpm: 'CF',
  yarn: '',
};
// Values these take only when they are glued to the letter.
const GLUED_ONLY = 'uS';

/** The letters of a cluster, up to and with the first that takes a value. */
function clusterOf(token: string, valued: string): string | undefined {
  const cluster = /^-([A-Za-z0-9]+)/.exec(token)?.[1];
  if (cluster === undefined) return undefined;
  const end = [...cluster].findIndex(letter => valued.includes(letter));
  return end === -1 ? cluster : cluster.slice(0, end + 1);
}

/**
 * `--force=x` -> force; `-rf` -> recursive, force. A long single-dash word of a
 * program whose options are not known keeps its dash: it may be a flag with its
 * value attached, as in `-pSECRET`.
 */
export function flagNames(token: string, valued?: string): string[] {
  if (token.startsWith('--')) {
    const name = token.slice(2).split('=')[0]!.toLowerCase();
    return name ? [name] : [];
  }
  const cluster =
    valued === undefined
      ? /^-([A-Za-z]{1,4})(?=$|[^A-Za-z-])/.exec(token)?.[1]
      : clusterOf(token, valued);
  if (!cluster) return token.length > 1 ? [token.toLowerCase()] : [];
  return [...cluster].map(letter =>
    letter === 'f' ? 'force' : letter === 'r' || letter === 'R' ? 'recursive' : letter,
  );
}

/** Whether the word behind a cluster is the value of its last letter. */
function takesNext(token: string, valued: string | undefined): boolean {
  if (valued === undefined || !/^-[A-Za-z0-9]+$/.test(token)) return false;
  const last = token.at(-1)!;
  return (
    clusterOf(token, valued)!.length === token.length - 1 &&
    valued.includes(last) &&
    !GLUED_ONLY.includes(last)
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
  /** Files the command in front of a pipe lists, as far as that can be told. */
  brings?: string[];
  trail: Trail;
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
  trail?: Trail;
}

interface GitSetting {
  key: string;
  value: string;
}

/** What the commands of an action leave behind for those that follow. */
interface Trail {
  /** Files written so far, with what is in them. Undefined where that is not known. */
  scripts: Map<string, string | undefined>;
  /** Programs that go by another name: an alias, a copy or a link. */
  names: Map<string, CommandWord[]>;
  settings: GitSetting[];
  /** The branch that was checked out. */
  branch?: string;
}

const newTrail = (): Trail => ({ scripts: new Map(), names: new Map(), settings: [] });

const site = (read: Site['read'], command: Partial<ReadCommand> = {}): Site => ({
  directories: [NOWHERE],
  variables: new Map(),
  stdin: [],
  inputs: [],
  piped: false,
  settled: false,
  environments: [],
  trail: newTrail(),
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
  const { directories, budget, settled, trail } = at;
  const fed = at.fed || at.piped || at.stdin.length > 0 || at.inputs.length > 0;
  const steps = at.read(code, { directories, variables, budget, settled, fed, trail });
  return code.includes(UNKNOWN) ? [...steps, unreadStep(code)] : steps;
}

const MAX_SCRIPT_BYTES = 64 * 1024;
const OWN_INPUT = /^(?:-|\/dev\/stdin|(?:\/proc\/self|\/dev)\/fd\/0)$/;
// Setups that put a tool on the path and run nothing the user would name.
const KNOWN_SETUP = /\/(?:\.nvm|nvm)\/(?:nvm\.sh|bash_completion)$|\/\.cargo\/env$/;

/** The steps of a file the shell reads as if its lines were typed here. */
function sourcedSteps(file: string, at: Site): Step[] {
  const input = OWN_INPUT.test(file) ? inputCode(at) : undefined;
  if (input !== undefined) return codeSteps(input, at);
  const [path, ...others] = at.directories.map(directory => absolutePath(file, directory));
  const activates = at.environments.some(folder =>
    [`${folder}/bin/activate`, `${folder}/Scripts/activate`].includes(path!),
  );
  if (at.settled && (activates || KNOWN_SETUP.test(path!))) return [];
  if (at.settled && others.length === 0 && !path!.includes(UNKNOWN)) {
    const script = readSmallFile(path!, MAX_SCRIPT_BYTES);
    if (script !== undefined) {
      return codeSteps(script, at).map(step => ({ ...step, sourced: true }));
    }
  }
  const written = writtenScript(file, at);
  return [unreadStep(`source ${file}`), ...(written ? codeSteps(written, at) : [])];
}

/**
 * What this action put in a file before it runs it: UNKNOWN if the action wrote
 * it and does not say what, undefined if it did not write it.
 */
function writtenScript(file: string, { directories, trail }: Site): string | undefined {
  if (trail.scripts.size === 0) return undefined;
  const paths = directories
    .map(directory => absolutePath(file, directory))
    .filter(path => trail.scripts.has(path));
  if (paths.length === 0) return undefined;
  return paths.map(path => trail.scripts.get(path)).find(text => text !== undefined) ?? UNKNOWN;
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

/** What `cmd /c` runs: everything behind it, in which `^` only keeps a sign from acting. */
function commandPromptHandover(args: CommandWord[], at: Site): Handover | undefined {
  const texts = args.map(arg => arg.text);
  const from = texts.findIndex(text => /^\/{1,2}[ck]/i.test(text));
  if (from === -1) return undefined;
  const glued = texts[from]!.replace(/^\/{1,2}[ck]/i, '');
  const code = [glued, ...texts.slice(from + 1)].filter(Boolean).join(' ');
  return { steps: codeSteps(code.replaceAll('^', ''), at) };
}

// PowerShell takes any beginning of an option's name for the option.
const beginsOption = (text: string, name: string, shortest: number): boolean =>
  text.length > shortest && `-${name}`.startsWith(text.toLowerCase());
const POWERSHELL_VALUES =
  /^-(?:ex\w*|ep|w|wi\w*|v\w*|inp\w*|if|o\w*|config\w*|ps\w*|wo\w*|wd|settings\w*|cus\w*)$/i;

function powershellHandover(args: CommandWord[], at: Site): Handover | undefined {
  const texts = args.map(arg => arg.text);
  for (let index = 0; index < texts.length; index++) {
    const text = texts[index]!.replace(/^[/\u2013\u2014](?=[a-z])/i, '-');
    const code = texts.slice(index + 1).join(' ');
    if (/^-e(?:nc?|c)?$/i.test(text) || beginsOption(text, 'encodedcommand', 3)) {
      return { steps: [unreadStep(text)], acts: true };
    }
    if (beginsOption(text, 'commandwithargs', 1) || /^-cwa$/i.test(text)) {
      return { steps: code === '-' ? inputSteps(at) : codeSteps(plainPowershell(code), at) };
    }
    if (beginsOption(text, 'file', 1)) return scriptHandover(texts[index + 1] ?? '-', at);
    if (POWERSHELL_VALUES.test(text)) index += 1;
    else if (!text.startsWith('-')) {
      if (/\.ps1$/i.test(text)) return scriptHandover(text, at);
      return { steps: codeSteps(plainPowershell(texts.slice(index).join(' ')), at) };
    }
  }
  return inputHandover('pwsh', args, at);
}

/** In PowerShell a backtick keeps a sign from acting, and before a letter does nothing. */
const plainPowershell = (code: string): string => code.replace(/`(?=\S)/g, '');

const inputSteps = (at: Site): Step[] => codeSteps(inputCode(at) ?? '', at);

/** A script a shell is given by name. */
function scriptHandover(file: string, at: Site): Handover | undefined {
  if (file === PIPE_FILE) return { steps: [unreadStep(PIPE_FILE)], acts: true };
  const script = writtenScript(file, at);
  return script === undefined ? undefined : { steps: codeSteps(script, at), acts: true };
}

/** What a shell reads from its input when it is given neither code nor a script. */
function inputHandover(program: string, args: CommandWord[], at: Site): Handover | undefined {
  const code = codeOnInput(program, args, at);
  if (code !== undefined) return { steps: codeSteps(code, at), acts: true };
  const [file] = at.inputs;
  return file === undefined ? undefined : { steps: sourcedSteps(file, at), acts: true };
}

/** What a shell runs that is given code, on its command line or its input. */
function shellHandover(program: string, args: CommandWord[], at: Site): Handover | undefined {
  if (/^(?:pwsh|powershell)$/.test(program)) return powershellHandover(args, at);
  const texts = args.map(arg => arg.text);
  if (program === 'fish') {
    const code = optionValues(texts, 'cC', 'command init-command');
    if (code.length > 0) return { steps: code.flatMap(one => codeSteps(one, at)) };
  }
  let takesCode = false;
  let takesInput = false;
  let index = 0;
  for (; index < args.length; index++) {
    const text = texts[index]!;
    if (text === '--') {
      index += 1;
      break;
    }
    if (text === '-' || !/^[-+]./.test(text)) break;
    if (/^-[a-z]{0,8}$/i.test(text)) {
      takesCode ||= text.includes('c');
      takesInput ||= text.includes('s');
    }
    if (/^(?:[-+][a-z]*o|[-+]O|--rcfile|--init-file)$/.test(text)) index += 1;
  }
  const [operand, ...rest] = texts.slice(index);
  if (takesCode && operand !== undefined) {
    const variables = new Map(at.variables);
    for (const [place, text] of rest.entries()) variables.set(String(place), [text]);
    for (const all of ['@', '*']) variables.set(all, [rest.slice(1).join(' ')]);
    return { steps: codeSteps(operand, at, variables) };
  }
  if (operand !== undefined && !OWN_INPUT.test(operand) && !takesInput) {
    return scriptHandover(operand, at);
  }
  return inputHandover(program, args, at);
}

/** The program and arguments that `Start-Process` is given. */
function startedProcess(args: CommandWord[]): CommandWord[] {
  const command: CommandWord[] = [];
  for (let index = 0; index < args.length; index++) {
    const { text } = args[index]!;
    if (/^-(?:wait|nonewwindow|passthru|usenewenvironment)$/i.test(text)) continue;
    if (/^-(?:argumentlist|args|filepath)$/i.test(text)) continue;
    if (text.startsWith('-') && command.length === 0) index += 1;
    else
      command.push(
        ...text
          .split(',')
          .filter(Boolean)
          .map(word => ({ text: word.trim() })),
      );
  }
  return command;
}

const PYTHON_MODULE = /^-[bBdEIOPqRsSuvx]*m([^]*)$/;

/** The module `python -m` runs, and what is behind it. */
function pythonModule(args: CommandWord[]): CommandWord[] | undefined {
  for (let index = 0; index < args.length; index++) {
    const { text } = args[index]!;
    const glued = PYTHON_MODULE.exec(text)?.[1];
    if (glued !== undefined) {
      return glued ? [{ text: glued }, ...args.slice(index + 1)] : args.slice(index + 1);
    }
    if (/^-[WX]$/.test(text)) index += 1;
    else if (!/^-[A-Za-z]/.test(text) || /^-[A-Za-z]*c/.test(text)) return undefined;
  }
  return undefined;
}

/** What a module of Python's own does with the code or the script it is given. */
function moduleHandover(python: string, words: CommandWord[], at: Site): Handover {
  const [module, ...rest] = words;
  const texts = rest.map(arg => arg.text);
  const code = (text: string): Handover => ({
    steps: [codeStep({ ...emptyStep(), program: python }, python, text, texts, at)],
    acts: true,
  });
  switch (module?.text) {
    case 'timeit': {
      const setup = optionValues(texts, 's', 'setup');
      const statements = skipOptions('timeit', rest).map(arg => arg.text);
      return code([...setup, ...statements].join('\n'));
    }
    case 'code':
    case 'asyncio':
      return code(inputCode(at) ?? '');
    case 'pdb':
    case 'cProfile':
    case 'profile':
    case 'trace': {
      const commands = optionValues(texts, 'c', 'command');
      if (module.text === 'pdb' && (commands.length > 0 || inputCode(at) !== undefined)) {
        return code([...commands, inputCode(at) ?? ''].join('\n'));
      }
      return { words: [{ text: python }, ...skipOptions(module.text, rest)] };
    }
    default:
      return { words };
  }
}

/** What `bash -c`, `npx`, `uv run`, `eval` and the like hand over to. */
function handover(program: string, args: CommandWord[], at: Site): Handover | undefined {
  const text = args.map(arg => arg.text);
  if (SHELLS.has(program)) return shellHandover(program, args, at);
  if (program === 'cmd') return commandPromptHandover(args, at);
  if (program === 'eval') return { steps: codeSteps(text.join(' '), at) };
  if (program === 'iex' || program === 'invoke-expression') {
    const code = text.filter(word => !/^-command$/i.test(word)).join(' ') || inputCode(at);
    return { steps: codeSteps(plainPowershell(code ?? ''), at) };
  }
  if (/^(?:start-process|saps)$/.test(program)) return { words: startedProcess(args) };
  if (program === 'source' || program === '.') {
    return text[0] === undefined ? undefined : { steps: sourcedSteps(text[0], at), acts: true };
  }
  const later = (steps: Step[]): Handover => ({
    steps: steps.map(step => ({ ...step, skipped: true })),
  });
  if (program === 'trap') return later(codeSteps(text[0] ?? '', at));
  if (program === 'alias') {
    const bodies = text.map(definition => ASSIGNMENT.exec(definition)?.[2] ?? '');
    return later(bodies.flatMap(body => codeSteps(body, at)));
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
      return name ? environmentSteps(name, value!, at) : [];
    });
    return steps.length > 0 ? { steps, acts: true } : undefined;
  }
  if (/^python3?$/.test(program)) {
    const module = pythonModule(args);
    if (module) return moduleHandover(program, module, at);
  }
  // The usual stand-in for `timeout` where there is none.
  if (program === 'perl' && text[0] === '-e') {
    const [, limit] = LIMITS_TIME.exec(text[1] ?? '') ?? [];
    if (limit !== undefined) return { words: args.slice(/^\d/.test(limit) ? 2 : 3) };
  }
  if (program === 'find') return { steps: foundSteps(text, at), acts: true };
  if (/^fd(?:find)?$/.test(program)) return { steps: fdSteps(text, at), acts: true };
  if (program === 'git') return { steps: gitSteps(args, at), acts: true };
  if (program === 'make' || program === 'gmake') {
    const steps = makeSteps(text, at);
    return steps.length > 0 ? { steps, acts: true } : undefined;
  }
  let rest = skipOptions(program, args);
  if (!/^(?:npx|bunx|pnpx|uvx)$/.test(program)) {
    const sub = rest[0]?.text ?? '';
    const runs =
      (PACKAGE_MANAGERS.has(program) && /^(?:exec|dlx|x)$/.test(sub)) ||
      (/^(?:uv|poetry|pipenv)$/.test(program) && sub === 'run') ||
      (program === 'bundle' && sub === 'exec');
    if (!runs) {
      if (PACKAGE_MANAGERS.has(program)) return packageHandover(program, args, rest, at);
      return handedText(program, args, at);
    }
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

// What pnpm, yarn and bun do themselves under the name of another program.
const PACKAGE_WORDS = words('rm ls ln cp install add remove link unlink create init pack test');

/**
 * What a package manager runs: a program it is given by name, as in `pnpm git
 * push`, or a script this action has just written into package.json.
 */
function packageHandover(
  program: string,
  args: CommandWord[],
  rest: CommandWord[],
  at: Site,
): Handover | undefined {
  const isRun = /^(?:run|run-script|rum|urn)$/.test(rest[0]?.text ?? '');
  const command = isRun ? skipOptions(program, rest.slice(1)) : rest;
  const first = command[0]?.text ?? '';
  if (program !== 'npm' && startsProgram(first) && (isRun || !PACKAGE_WORDS.has(first))) {
    return { words: command };
  }
  if (/^(?:pkg|set-script)$/.test(first)) {
    const scripts = args.flatMap(({ text }) => /^scripts\.[^=]*=([^]*)$/.exec(text)?.[1] ?? []);
    const steps = [...scripts, ...(first === 'set-script' ? [command[2]?.text ?? ''] : [])];
    return { steps: steps.flatMap(script => codeSteps(script, at)), acts: true };
  }
  const manifest = writtenScript('package.json', at);
  if (manifest === undefined || (!isRun && !/^(?:t|tst|test|start|stop|restart)$/.test(first))) {
    return handedText(program, args, at);
  }
  const name = /^ts?t?$/.test(first) ? 'test' : first;
  return { steps: codeSteps(scriptsIn(manifest, name), at), acts: true };
}

/** The commands package.json has for a script and what runs around it. */
function scriptsIn(manifest: string, name: string): string {
  try {
    const { scripts = {} } = JSON.parse(manifest) as { scripts?: Record<string, unknown> };
    const found = [`pre${name}`, name, `post${name}`].map(key => scripts[key]);
    return found.filter(script => typeof script === 'string').join('\n');
  } catch {
    return UNKNOWN;
  }
}

/** The recipes of a makefile that comes with the command, or that it has just written. */
function makeSteps(args: string[], at: Site): Step[] {
  const files = optionValues(args, 'f', 'file makefile');
  const texts = optionValues(args, '', 'eval');
  for (const file of files.length > 0 ? files : ['GNUmakefile', 'makefile', 'Makefile']) {
    if (file === PIPE_FILE) texts.push(UNKNOWN);
    else texts.push((OWN_INPUT.test(file) ? inputCode(at) : writtenScript(file, at)) ?? '');
  }
  return texts.flatMap(text => {
    if (text.includes(UNKNOWN)) return [unreadStep(text)];
    const recipes = text
      .split(/\n|\\n/)
      .flatMap(
        line => /^\t+(.*)$/.exec(line)?.[1] ?? /^[^\t#=]*:[^;=]*;(.*)$/.exec(line)?.[1] ?? [],
      )
      .map(line => line.replace(/^\s*[@+-]+/, ''));
    return codeSteps(recipes.join('\n'), at);
  });
}

const LIMITS_TIME =
  /^\s*alarm\s*\(?\s*(\d+|shift(?:\s*\(?@ARGV\)?)?)\s*\)?\s*;\s*exec\s*\(?\s*@ARGV\s*\)?\s*;?\s*$/;

/** What a `find` comes across, as globs, and the names it is told to leave out. */
function foundBy(args: string[]): { found: string[]; except: string[] } {
  const search = args.filter(arg => !/^-[HLP]$/.test(arg));
  const start = search.findIndex(arg => /^[-!(]/.test(arg));
  const folders = start === -1 ? search : search.slice(0, start);
  const isEither = search.some(arg => /^-o(?:r)?$/.test(arg));
  const wanted: Array<{ byPath: boolean; name: string }> = [];
  const except: string[] = [];
  for (const [index, name] of search.entries()) {
    const [, test] = /^-i?(name|path|wholename)$/.exec(search[index - 1] ?? '') ?? [];
    if (test === undefined) continue;
    const isLeftOut = /^(?:!|-not)$/.test(search[index - 2] ?? '');
    if (isLeftOut || search[index + 1] === '-prune') except.push(name);
    else wanted.push({ byPath: test !== 'name', name });
  }
  // All the tests have to hold, so any one of them says enough.
  const byName = wanted.filter(({ byPath }) => !byPath);
  const names = isEither || byName.length === 0 ? wanted : byName;
  const found = (folders.length > 0 ? folders : ['.']).flatMap(folder =>
    names.length > 0
      ? names.flatMap(({ name }) => {
          const plain = name.replace(/^\.?\//, '');
          // Here a wildcard stands for the dot of a hidden file as well.
          const hidden = /^\*/.test(plain)
            ? [`.${plain}`]
            : /^\?/.test(plain)
              ? [`.${plain.slice(1)}`]
              : [];
          return [plain, ...hidden].map(one => `${folder}/**/${one}`);
        })
      : [`${folder}/**`],
  );
  return { found, except };
}

/** The steps of a command that is run with each of some files. */
function eachSteps(command: string[], found: string[], except: string[], at: Site): Step[] {
  const names = command.some(word => /\{\/{0,2}\.?\}/.test(word)) ? command : [...command, '{}'];
  const filled = names.flatMap(word =>
    /\{\/{0,2}\.?\}/.test(word) ? found.map(path => word.replace(/\{\/{0,2}\.?\}/g, path)) : [word],
  );
  const steps = commandSteps(
    filled.map(text => ({ text })),
    at,
  );
  return except.length > 0 ? steps.map(step => ({ ...step, except })) : steps;
}

/** What `find` does with the files it finds. */
function foundSteps(args: string[], at: Site): Step[] {
  const { found, except } = foundBy(args);
  const steps = args.includes('-delete') ? eachSteps(['rm', '-r'], found, except, at) : [];
  for (const [index, arg] of args.entries()) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(arg)) continue;
    const end = args.findIndex((word, place) => place > index && /^(?:;|\+)$/.test(word));
    const command = args.slice(index + 1, end === -1 ? undefined : end);
    const files = command.some(word => word.includes('{}')) ? found : [];
    steps.push(...eachSteps(command, files, except, at));
  }
  return steps;
}

/** What `fd` does with the files it finds. */
function fdSteps(args: string[], at: Site): Step[] {
  const run = args.findIndex(arg => /^(?:-[xX]|--exec(?:-batch)?)$/.test(arg));
  if (run === -1) return [];
  const search = args.slice(0, run);
  const extensions = optionValues(search, 'e', 'extension');
  const [pattern = '.', ...folders] = skipOptions(
    'fd',
    search.map(text => ({ text })),
  ).map(word => word.text);
  const ending = /^\\?\.(\w+)\$$/.exec(pattern)?.[1];
  const endings = ending ? [...extensions, ending] : extensions;
  const names = endings.length > 0 ? endings.map(end => `**/*.${end}`) : ['**'];
  const found = (folders.length > 0 ? folders : ['.']).flatMap(folder =>
    names.map(name => `${folder}/${name}`),
  );
  const except = optionValues(search, 'E', 'exclude');
  return eachSteps(
    args.slice(run + 1).filter(arg => arg !== ';'),
    found,
    except,
    at,
  );
}

const DECLARES = /^(?:export|declare|typeset|local|readonly)$/;
// Variables whose value is a command that something else runs.
const HOLDS_COMMAND =
  /^(?:GIT_(?:SSH_COMMAND|SSH|EDITOR|SEQUENCE_EDITOR|PAGER|EXTERNAL_DIFF|ASKPASS|PROXY_COMMAND)|EDITOR|VISUAL|PAGER|MANPAGER|BROWSER|LESSOPEN|PROMPT_COMMAND)$/;
// Variables that make an interpreter run something of their own first.
const LOADS_CODE: Record<string, RegExp> = {
  NODE_OPTIONS:
    /(?:--(?:import|require|loader|experimental-loader)[= ]|-r )\s*["']?(?:data:|\uE002|\/dev\/fd)/,
  PYTHONSTARTUP: /./,
  PERL5DB: /./,
  PERL5OPT: /(?:^|\s)-(?:[mMdI]|[A-Za-z]*[eE])/,
  RUBYOPT: /(?:^|\s)-(?:e|r\s*["']?[./\uE002])/,
};
const NODE_LOADS = 'require import loader experimental-loader';

/** What setting a variable makes a later command run. */
function environmentSteps(name: string, value: string, at: Site): Step[] {
  if (HOLDS_COMMAND.test(name)) return codeSteps(value, at);
  if (name === 'BASH_ENV' && value !== '') return sourcedSteps(value, at);
  const loads =
    LOADS_CODE[name]?.test(value) ||
    (name === 'NODE_OPTIONS' &&
      optionValues(value.split(/\s+/), 'r', NODE_LOADS).some(
        script => writtenScript(script, at) !== undefined,
      ));
  return loads ? [unreadStep(`${name}=${value}`)] : [];
}

// Git settings whose value is a command.
const COMMAND_SETTING =
  /^(?:alias\.\S+|core\.(?:sshcommand|pager|editor|askpass|fsmonitor|gitproxy)|sequence\.editor|pager\.[\w-]+|diff\.external|(?:diff|difftool|merge|mergetool|filter)\.\S+\.(?:command|textconv|cmd|driver|clean|smudge|process)|remote\.\S+\.(?:uploadpack|receivepack)|credential\.(?:\S+\.)?helper|gpg\.(?:\S+\.)?program)$/i;
const INCLUDES_SETTINGS = /^include(?:if\..*)?\.path$/i;

/** Settings git is given for one run: behind `-c`, or in variables of its own. */
function gitSettings(args: string[], variables: Variables): GitSetting[] {
  const settings: GitSetting[] = [];
  const add = (key: string, value: string): void => void settings.push({ key, value });
  const valuesOf = (name: string): string[] => variables.get(name) ?? [];
  for (let index = 0; args[index]?.startsWith('-'); index++) {
    const arg = args[index]!;
    if (arg === '-c') {
      const [, key = '', value = 'true'] = /^([^=]*)(?:=([^]*))?$/.exec(args[++index] ?? '') ?? [];
      add(key, value);
    } else if (arg.startsWith('--config-env')) {
      const given = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (args[++index] ?? '');
      const end = given.lastIndexOf('=');
      const values = valuesOf(given.slice(end + 1));
      for (const value of values.length > 0 ? values : [UNKNOWN]) add(given.slice(0, end), value);
    } else if (VALUE_OPTIONS.git!.has(arg)) index += 1;
  }
  for (const [name, keys] of variables) {
    const place = /^GIT_CONFIG_KEY_(\d+)$/.exec(name)?.[1];
    if (place === undefined) continue;
    const values = valuesOf(`GIT_CONFIG_VALUE_${place}`);
    for (const key of keys) {
      for (const value of values.length > 0 ? values : [UNKNOWN]) add(key, value);
    }
  }
  for (const text of valuesOf('GIT_CONFIG_PARAMETERS')) {
    if (text.includes(UNKNOWN)) add(UNKNOWN, UNKNOWN);
    for (const [, key, value] of text.matchAll(/'([^'=]+)(?:'='|=)([^']*)'/g)) add(key!, value!);
  }
  for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG']) {
    for (const path of valuesOf(name)) if (path && path !== '/dev/null') add('include.path', path);
  }
  return settings;
}

const inQuotes = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** What a setting makes git run, with the arguments behind the alias it defines. */
function settingSteps({ key, value }: GitSetting, rest: string[], at: Site): Step[] {
  if (key.includes(UNKNOWN) || INCLUDES_SETTINGS.test(key)) return [unreadStep(`git ${key}`)];
  if (!COMMAND_SETTING.test(key)) return [];
  const [sub, ...args] = rest;
  const alias = /^alias\.(.*)$/i.exec(key)?.[1];
  if (alias === undefined) return codeSteps(value.replace(/^!/, ''), at);
  const isCalled = sub !== undefined && sub === alias && value.split(/\s/)[0] !== sub;
  const command = [value.replace(/^!/, ''), ...(isCalled ? args.map(inQuotes) : [])].join(' ');
  return codeSteps(value.startsWith('!') ? command : `git ${command}`, at);
}

const GIT_HOOK = /\/(?:\.git\/hooks|\.husky(?:\/_)?)\/[\w-]+$/;
const RUNS_HOOKS = words(
  'commit push merge rebase checkout switch pull am cherry-pick revert gc worktree clone',
);

/** Commands git is told to run: an alias, or one for every commit or submodule. */
function gitSteps(args: CommandWord[], at: Site): Step[] {
  const rest = skipOptions('git', args).map(arg => arg.text);
  const [sub = '', ...given] = rest;
  const { trail } = at;
  const texts = args.map(arg => arg.text);
  const own = gitSettings(texts, at.variables);
  if (sub === 'config') {
    const [key, value] = given.filter(arg => !arg.startsWith('-') && arg !== 'set');
    if (key !== undefined && value !== undefined) {
      own.push({ key, value });
      trail.settings.push({ key, value });
    }
  }
  const aliases = trail.settings.filter(({ key }) => key.toLowerCase() === `alias.${sub}`);
  const steps = [...own, ...aliases].flatMap(setting => settingSteps(setting, rest, at));
  const commands = optionValues(
    rest.slice(1),
    /^(?:rebase|difftool)$/.test(sub) ? 'x' : sub === 'clone' ? 'u' : '',
    'exec extcmd upload-pack receive-pack tree-filter index-filter msg-filter env-filter ' +
      'parent-filter commit-filter tag-name-filter sendmail-cmd to-cmd cc-cmd header-cmd',
  );
  if (sub === 'grep') {
    commands.push(
      ...given.flatMap(arg => /^(?:-O|--open-files-in-pager=)([^]+)$/.exec(arg)?.[1] ?? []),
    );
  }
  // `ext::` is a transport that runs what follows.
  commands.push(...given.flatMap(arg => /^ext::([^]*)$/.exec(arg)?.[1] ?? []));
  if (sub === 'submodule' && given.includes('foreach')) {
    commands.push(
      given
        .slice(given.indexOf('foreach') + 1)
        .filter(arg => arg !== '--recursive')
        .join(' '),
    );
  }
  if (sub === 'bisect' && given[0] === 'run') commands.push(given.slice(1).join(' '));
  if (RUNS_HOOKS.has(sub)) {
    for (const [path, text] of trail.scripts)
      if (GIT_HOOK.test(path)) commands.push(text ?? UNKNOWN);
  }
  return [...steps, ...commands.flatMap(command => codeSteps(command, at))];
}

const SKIPS_HOOKS: Record<string, RegExp> = {
  HUSKY: /^0$/,
  HUSKY_SKIP_HOOKS: /^(?:1|true)$/,
  LEFTHOOK: /^(?:0|false)$/,
};

/** Whether git finds no hooks where a setting tells it to look. */
function hasNoHooks(path: string, directories: string[]): boolean {
  return directories.every(directory => {
    try {
      return path === '' || readdirSync(absolutePath(path, directory)).length === 0;
    } catch {
      return true;
    }
  });
}

/** Options that git is given by its settings or the environment instead of in words. */
function flagsFromSettings(sub: string, args: string[], at: Site): string[] {
  const flags: string[] = [];
  for (const { key, value } of [...at.trail.settings, ...gitSettings(args, at.variables)]) {
    if (/^core\.hookspath$/i.test(key) && hasNoHooks(value, at.directories))
      flags.push('no-verify');
    if (sub !== 'push' || !/^remote\..+\.(?:push|mirror)$/i.test(key)) continue;
    if (/^\+|^(?:true|yes|on|1)$/i.test(value)) flags.push('force');
  }
  const skips = Object.entries(SKIPS_HOOKS).some(([name, off]) =>
    at.variables.get(name)?.some(value => off.test(value)),
  );
  return skips ? [...flags, 'no-verify'] : flags;
}

const startsProgram = (text: string): boolean => {
  const name = programName(text);
  return (
    (PROGRAMS.has(name) || INTERPRETERS.has(name) || WRAPPERS.has(name) || name === 'audrey') &&
    !/\s/.test(text)
  );
};

// Options that take a command to run, by the programs that have them.
const COMMAND_OPTIONS: Array<[programs: RegExp, short: string, long?: string]> = [
  [
    /^(?:g|bsd)?tar$/,
    'IF',
    'checkpoint-action to-command use-compress-program rsh-command info-script new-volume-script',
  ],
  [/^rsync$/, 'e', 'rsh rsync-path'],
  [/^(?:g?split)$/, '', 'filter'],
  [/^g?sort$/, '', 'compress-program'],
  [/^man$/, 'P', 'pager'],
  [/^(?:ssh|scp|sftp)$/, 'o'],
  [/^rg$/, '', 'pre hostname-bin'],
  [/^zip$/, '', 'tt unzip-command'],
  [/^gdb$/, '', 'ex iex eval-command init-eval-command'],
  [/^lldb$/, 'oO', 'one-line one-line-before-file'],
];

/** Commands a program is given as the value of an option. */
function optionSteps(program: string, args: CommandWord[], at: Site): Step[] {
  const texts = args.map(arg => arg.text);
  if (program === 'socat') {
    const addresses = texts.flatMap(
      text => /^(?:exec|system|shell):([^]*)$/i.exec(text)?.[1] ?? [],
    );
    return addresses.flatMap(command => codeSteps(command, at));
  }
  const [, short, long] = COMMAND_OPTIONS.find(([programs]) => programs.test(program)) ?? [];
  if (short === undefined) return [];
  return optionValues(texts, short, long).flatMap(value => {
    if (/^(?:ssh|scp|sftp)$/.test(program)) {
      const command = /^(?:Proxy|Local|KnownHosts)Command[= ]([^]*)$/i.exec(value)?.[1];
      return command === undefined ? [] : codeSteps(command, at);
    }
    if (/^(?:gdb|lldb)$/.test(program)) {
      const command = /^\s*(?:(?:platform )?shell\b|!)\s*([^]*)$/.exec(value)?.[1];
      if (command !== undefined) return codeSteps(command, at);
      return /^\s*(?:python|py|script|source|pipe|\|)\b/.test(value) ? [unreadStep(value)] : [];
    }
    // What tar does at a checkpoint need not be a command.
    if (/^(?:dot|echo|sleep|bell|ttyout|totals|wait)\b/.test(value)) return [];
    return codeSteps(value.replace(/^exec=/, ''), at);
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
  const isJob = program === 'launchctl' && args.some(({ text }) => text === 'submit');
  const familiar = !isJob && (SUBCOMMAND_PROGRAMS.has(program) || PROGRAMS.has(program));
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

// Text behind one of these is meant for a reader.
const TEXT_OPTION =
  /^(?:-[A-Za-z]*[mbtnqSGFfdlHD]|--(?:message|title|body|notes?|description|comment|reason|subject|text|grep|author|committer|trailer|format|pretty|date|template|jq|search|query|name|label|prompt|field|raw-field|header|data\S*|help))$/;
// They take text and run none of it: other agents, which have hooks of their
// own, test runners told which test to run, and whatever prints or sends.
const READS_TEXT = words(
  'claude claude-code codex gemini aider llm ollama audrey say logger wall write mail mailx ' +
    'sendmail notify-send terminal-notifier osascript http https httpie xh glab jira linear slack ' +
    'vitest jest pytest mocha playwright cypress ava tap rspec phpunit psql mysql sqlite3 duckdb',
);
const PROGRAM_WORD = /(?:^|[\s!;|&('"`:=])([\w./-]+)(?=\s)/g;

/** The texts among a program's arguments that nothing says it only prints or stores. */
export function textsToRun(program: string, args: string[]): string[] {
  if (OPERAND_PROGRAMS.has(program) || READS_TEXT.has(program)) return [];
  return args.flatMap((text, index) => {
    if (!/\s/.test(text)) return [];
    const [, name, value = text] = /^(--?[\w-]+|\w+)=([^]*)$/.exec(text) ?? [];
    const option = name ?? args[index - 1] ?? '';
    if (TEXT_OPTION.test(option) || /^-[A-Za-z]*[mF]./.test(text)) return [];
    // Behind `-c` stands an interpreter's own code, which is read as such.
    const isForScript = option.startsWith('--') && TEXT_TO_RUN.has(option);
    return INTERPRETERS.has(program) && !isForScript ? [] : [value];
  });
}

/** Commands in the text a program is given and may run. */
function hintedSteps(program: string, args: CommandWord[], at: Site): Step[] {
  const texts = args.map(arg => arg.text);
  return textsToRun(program, texts).flatMap(value => {
    const start = [...value.matchAll(PROGRAM_WORD)].find(([, word]) => {
      const inner = programName(word!);
      return PROGRAMS.has(inner) || SHELLS.has(inner);
    });
    if (!start) return [];
    const command = value.slice(start.index + start[0].length - start[1]!.length);
    return codeSteps(command.replace(/['"`)]+$/, ''), at)
      .filter(step => step.unread === undefined && step.program !== undefined)
      .map(step => ({ ...step, hinted: true }));
  });
}

/** The words an alias or a renamed copy of a program stands for. */
function boundName(
  head: CommandWord,
  directories: string[],
  { trail }: Site,
): CommandWord[] | undefined {
  if (trail.names.size === 0) return undefined;
  const paths = /[\\/]/.test(head.text)
    ? directories.map(directory => absolutePath(head.text, directory))
    : [head.text];
  return paths.map(path => trail.names.get(path)).find(Boolean);
}

/** Turns the words of one simple command into the steps it takes, wrappers first. */
function commandSteps(input: CommandWord[], at: Site): Step[] {
  const steps: Step[] = [];
  let variables = at.variables;
  let { directories } = at;
  let programPath: string | undefined;
  let prefix = new Map<string, string>();
  let openEnvironment = false;
  const renamed = new Set<string>();
  const add = (step: Step): void => {
    steps.push({
      directories,
      variables,
      prefix,
      ...(openEnvironment ? { openEnvironment } : {}),
      ...(programPath ? { programPath } : {}),
      ...step,
    });
  };
  let rest = [...input];
  let wrapper = '';
  for (;;) {
    const head = rest[0];
    if (!head) return steps;
    if (!head.quoted && KEYWORD.test(head.text)) {
      rest = rest.slice(1);
      continue;
    }
    const [, assigned, value] = ASSIGNMENT.exec(head.text) ?? [];
    if (assigned !== undefined) {
      steps.push(...environmentSteps(assigned, value!, at));
      variables = new Map(variables).set(assigned, [value!]);
      prefix = new Map(prefix).set(assigned, value!);
      rest = rest.slice(1);
      continue;
    }
    const bound = renamed.has(head.text) ? undefined : boundName(head, directories, at);
    if (bound) {
      renamed.add(head.text);
      rest = [...bound, ...rest.slice(1)];
      continue;
    }
    if (isBuilt(head)) {
      add(unreadStep(rest.map(word => word.text).join(' ')));
      // `env $(cat .env) npm start`: the words may be variables or a command.
      if (wrapper !== 'env' || !head.open || rest.length < 2) return steps;
      openEnvironment = true;
      rest = rest.slice(1);
      continue;
    }
    const program = programName(head.text);
    programPath = /[\\/]/.test(head.text) ? head.text : undefined;
    const args = rest.slice(1);
    const here = { ...at, variables, directories };
    const git = /^git-([a-z][a-z-]*)$/.exec(program)?.[1];
    if (git !== undefined && !/^(?:lfs|cliff|crypt|secret|absorb)$/.test(git)) {
      programPath = undefined;
      rest = [{ text: 'git' }, { text: git }, ...args];
      continue;
    }
    if (WRAPPERS.has(program)) {
      wrapper = program;
      const given = args.map(arg => arg.text);
      add({ ...commandStep(program, []), wraps: true, args: given });
      // `command -v git` asks where git is and runs nothing.
      if (program === 'command' && /^-[vV]$/.test(given[0] ?? '')) return steps;
      const code = splitString(program, args);
      if (code !== undefined) return [...steps, ...codeSteps(code, here)];
      rest = skipOptions(program, args);
      const own = given.slice(0, given.length - rest.length);
      // They drop what was set in front, all of it or a variable at a time.
      if (
        /^(?:sudo|doas)$/.test(program) ||
        own.some(arg => /^(?:-|-i|--ignore-environment)$/.test(arg))
      ) {
        prefix = new Map();
      }
      for (const name of program === 'env' ? optionValues(own, 'u', 'unset') : []) {
        prefix = new Map([...prefix].filter(([key]) => key !== name));
      }
      // `timeout 60 npm test`: the first operand is the limit.
      if (WRAPPERS_WITH_OPERAND.has(program)) rest = rest.slice(1);
      if (program === 'xargs' && rest.length > 0) rest = withInput(args, rest, at.brings);
      // An option this does not know may have taken the word in front.
      if (rest[0] && rest[1] && !startsProgram(rest[0].text) && startsProgram(rest[1].text)) {
        if (args[0]?.text.startsWith('-')) rest = rest.slice(1);
      }
      continue;
    }
    if (program === 'git' && args[0]?.text === '-C' && args[1]) {
      directories = directories.map(directory => absolutePath(args[1]!.text, directory));
    }
    const place = { ...here, directories };
    const script = programPath === undefined ? undefined : writtenScript(programPath, here);
    if (script !== undefined) {
      const [, interpreter = 'sh'] = /^#!\s*(?:\S*\/env\s+(?:-S\s+)?)?(\S+)/.exec(script) ?? [];
      const name = programName(interpreter);
      if (SHELLS.has(name)) {
        add(commandStep(program, args, place));
        return [...steps, ...codeSteps(script, here)];
      }
      add(
        codeStep(
          commandStep(program, args, place),
          name,
          script,
          args.map(arg => arg.text),
          place,
        ),
      );
      return steps;
    }
    const inner = handover(program, args, place);
    if (inner) {
      if (inner.acts) add(ownStep(program, programPath, args, place));
      else add({ ...commandStep(program, []), wraps: true });
      if (inner.steps) return [...steps, ...inner.steps, ...hintedSteps(program, args, place)];
      rest = inner.words!;
      continue;
    }
    const step = ownStep(program, programPath, args, place);
    const code = inlineCode(program, args, here);
    if (code !== undefined) {
      add(codeStep(step, program === 'rails' ? 'ruby' : program, code, step.args ?? [], place));
    } else {
      if (program === 'sed' && sedRunsPrograms(args)) step.unread = step.args!.join(' ');
      add(step);
    }
    return [...steps, ...hintedSteps(program, args, place)];
  }
}

/** Whether what a program does with its arguments is known. A script may do anything. */
export const isFamiliar = (program: string): boolean =>
  !INTERPRETERS.has(program) && (SUBCOMMAND_PROGRAMS.has(program) || PROGRAMS.has(program));

/** The step of a program itself. One nobody knows says nothing by `--help`. */
function ownStep(
  program: string,
  programPath: string | undefined,
  args: CommandWord[],
  at: Site,
): Step {
  const step = commandStep(program, args, at);
  const isKnown = PROGRAMS.has(program) || SUBCOMMAND_PROGRAMS.has(program);
  return programPath === undefined || isKnown ? step : { ...step, rehearses: false };
}

/** Marks a step with the code it runs, as code that was read or that could not be. */
function codeStep(step: Step, interpreter: string, code: string, args: string[], at: Site): Step {
  const environment = (name: string): string[] | undefined => at.variables.get(name);
  const own = args.findIndex(arg => arg.endsWith(code) || OWN_INPUT.test(arg));
  const known = canStartPrograms(interpreter, code) ? { unread: code } : { code };
  const scripts = localModules(code).map(module => ({
    parts: nameParts(basename(module)),
    script: true,
  }));
  return {
    ...step,
    ...known,
    operations: [...step.operations, ...scripts],
    codeFiles: filesOfCode(interpreter, code, { args: args.slice(own + 1), environment }),
  };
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
function withInput(
  args: CommandWord[],
  command: CommandWord[],
  brings: string[] = [UNKNOWN],
): CommandWord[] {
  const option = args.findIndex(({ text }) => /^-[IJ]/.test(text));
  const mark = args[option]?.text.slice(2) || args[option + 1]?.text;
  const input = brings.map(text => ({ text, filled: true }));
  if (option === -1 || !mark) return [...command, ...input];
  return command.flatMap(word =>
    word.text.includes(mark)
      ? input.map(({ text }) => ({ ...word, text: word.text.replaceAll(mark, text) }))
      : [word],
  );
}

// What the options that hold code look like, letters in front of them included.
// The code is the rest of the word, or the next one if there is none.
const CODE_OPTION: Array<[programs: RegExp, option: RegExp]> = [
  [/^python3?$/, /^-[bBdEhiIOPqRsSuvx]*c/],
  [/^(?:node|nodejs|bun|tsx|ts-node)$/, /^(?:-(?:pe|e|p)|--(?:eval|print)(?:=|$))/],
  [/^perl$/, /^-(?:[acfinpsStTuUvwWX]|[0l][0-7]*|C[A-Za-z0-9]*?)*[eE]/],
  [/^ruby$/, /^-(?:[acilnpsSUvwy]|W[0-2]?|0[0-7]*)*e/],
  [/^php$/, /^(?:-[acnqsvw]*[rBRE]|--(?:run|process-(?:begin|code|end))(?:=|$))/],
  [
    /^(?:osascript|lua|luajit|julia|groovy|Rscript|rscript|jshell|tclsh|wish)$/,
    /^(?:-[eE]|--eval(?:=|$))/,
  ],
];
const AWK = /^[gmn]?awk$/;

/** The code an interpreter is given on its command line or its input, or in a file just written. */
function inlineCode(program: string, args: CommandWord[], at: Site): string | undefined {
  if (program === 'deno' && args[0]?.text === 'eval') {
    return args.slice(1).find(({ text }) => !text.startsWith('-'))?.text;
  }
  if (program === 'rails') {
    const code = /^(?:runner|r)$/.test(args[0]?.text ?? '') ? args[1]?.text : undefined;
    return code !== undefined && /[\s('"]/.test(code) ? code : undefined;
  }
  if (AWK.test(program)) {
    if (args.some(({ text }) => /^(?:-f|--file)/.test(text))) return undefined;
    return args.find(({ text }, index) => {
      return !text.startsWith('-') && !/^-[Fvi]$/.test(args[index - 1]?.text ?? '');
    })?.text;
  }
  const [, option] = CODE_OPTION.find(([programs]) => programs.test(program)) ?? [];
  if (!option) return undefined;
  // Only looks whether the script can be read.
  if (/^node(?:js)?$/.test(program) && /^(?:-c|--check)$/.test(args[0]?.text ?? ''))
    return undefined;
  const code: string[] = [];
  let script: string | undefined;
  // Without an option in front that may have taken it.
  let sure = false;
  for (let index = 0; index < args.length; index++) {
    const { text } = args[index]!;
    if (OWN_INPUT.test(text) && code.length === 0 && !sure) return codeOnInput(program, args, at);
    if (text === PIPE_FILE && code.length === 0 && !sure) return UNKNOWN;
    const found = option.exec(text)?.[0];
    if (found !== undefined) code.push(text.slice(found.length) || (args[++index]?.text ?? ''));
    else if (VALUE_OPTIONS[program]?.has(text)) index += 1;
    else if (!text.startsWith('-')) {
      script ??= text;
      // What follows a script is for the script.
      sure ||= !args[index - 1]?.text.startsWith('-');
      if (code.length === 0 && sure && /[./]/.test(text)) break;
    }
  }
  const written = script === undefined || code.length > 0 ? undefined : writtenScript(script, at);
  if (written !== undefined) return written;
  if (/^(?:node|nodejs|bun|tsx|ts-node)$/.test(program)) {
    code.push(
      ...loadedFirst(
        args.map(arg => arg.text),
        at,
      ),
    );
  }
  if (code.length > 0) return code.join('\n');
  return script === undefined ? codeOnInput(program, args, at) : undefined;
}

/** Code node is told to load before anything else, when it is not a file of its own. */
function loadedFirst(args: string[], at: Site): string[] {
  return optionValues(args, 'r', NODE_LOADS).flatMap(module => {
    if (/^data:/.test(module) || module.includes(UNKNOWN) || module === PIPE_FILE) return [UNKNOWN];
    return writtenScript(module, at) ?? [];
  });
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

// Programs that have a `--dry-run`. A package manager hands it on to a script.
const REHEARSING_PROGRAMS = words(
  'git rsync make cargo helm kubectl twine uv poetry gh wrangler lerna nx changeset ' +
    'semantic-release release-it goreleaser rclone aws terraform tofu docker docker-compose ' +
    'podman apt apt-get pip pip3 composer gem brew vercel netlify firebase supabase serverless ' +
    'skaffold jsr ansible-playbook',
);
const PACKAGE_COMMANDS = words(
  'publish install i add ci uninstall un remove rm update up upgrade unpublish prune dedupe audit ' +
    'pack link deprecate dist-tag version config',
);

/**
 * Whether a command only shows what it would do, or how it is used. The last of
 * `--dry-run` and `--no-dry-run` decides, as it does for the program.
 */
function isRehearsal(program: string, args: string[], sub: string): boolean {
  const manages = PACKAGE_MANAGERS.has(program);
  const own = manages ? PACKAGE_COMMANDS.has(sub) : REHEARSING_PROGRAMS.has(program);
  const helps =
    (own || program === 'npm' || PROGRAMS.has(program) || SUBCOMMAND_PROGRAMS.has(program)) &&
    !INTERPRETERS.has(program) &&
    (!manages || own || program === 'npm');
  let [rehearses, explains] = [false, false];
  for (const [index, arg] of args.entries()) {
    if (arg === '--') break;
    // Git and npm take an option cut short.
    if (/^--no-d/.test(arg)) rehearses = false;
    else if (arg === '--dry-run') rehearses = !manages || args[index + 1] !== 'false';
    else if (arg.startsWith('--dry-run=')) {
      rehearses = /^(?:true|client|server|all)$/.test(arg.slice('--dry-run='.length));
    } else if (/^--no-h/.test(arg)) explains = false;
    else if (arg === '--help') explains = true;
  }
  return (rehearses && own) || (explains && helps);
}

const ASKS_ABOUT_ITSELF = ['help', 'version', 'v', 'V'];

/** The branch a git command works on without naming it. */
function impliedBranch(operands: string[], flags: Set<string>, at: Site): string | undefined {
  const [sub = '', ...given] = operands;
  if (sub === 'push') {
    if (['all', 'branches', 'mirror'].some(flag => flags.has(flag))) return UNKNOWN;
    const refs = given.slice(1);
    const pushesHead = refs.some(ref => /^\+?(?:HEAD|@)$/.test(ref));
    const namesNone = refs.length === 0 && !['tags', 'delete', 'd'].some(flag => flags.has(flag));
    if (!pushesHead && !namesNone) return undefined;
  } else if (!/^(?:commit|merge|rebase|revert|cherry-pick|am|pull|reset)$/.test(sub)) {
    return undefined;
  }
  const [directory = NOWHERE] = at.directories;
  if (at.trail.branch !== undefined) return at.trail.branch;
  return directory.startsWith(NOWHERE) ? undefined : currentBranch(directory);
}

function commandStep(program: string, args: CommandWord[], at: Site = site(writtenSteps)): Step {
  const flags = new Set<string>();
  const values: string[] = [];
  const loose: string[] = [];
  const texts = args.map(arg => arg.text);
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
  // Behind `-F` or `-b` of a program nobody knows may stand a file as well as a message.
  const mayTakeFile = (next = ''): boolean =>
    !isFamiliar(program) && /[./~\uE002]/.test(next) && !/\s/.test(next);
  const ownCluster = (): string | undefined => CLUSTERS[`${program} ${found[0]?.text}`];
  const valued = (): string | undefined => ownCluster() ?? CLUSTERS[program];
  const takesMessage = (text: string): boolean =>
    MESSAGE_FLAGS.has(text) && !takesFiles && (text.startsWith('--') || ownCluster() === undefined);
  for (let i = 0; i < args.length; i++) {
    const { text, filled, quoted, strange } = args[i]!;
    if (text === OMITTED) partial = true;
    else if (takesValue(text)) {
      for (const name of flagNames(text, valued())) flags.add(name);
      values.push(args[++i]?.text ?? '');
    } else if (text !== '-' && text.startsWith('-')) {
      if (/^--dry-run=(?:false|none)$/.test(text)) continue;
      if (text === '--') optionsEnded = true;
      else if (text.includes(UNKNOWN) && !optionsEnded) loose.push(text);
      for (const name of flagNames(text, valued())) flags.add(name);
      if (takesMessage(text) && !mayTakeFile(args[i + 1]?.text)) i++;
      else if (takesNext(text, valued())) {
        const next = args[++i]?.text ?? '';
        if (program !== 'git') values.push(next);
      } else if (!text.includes('=')) sure &&= SWITCHES.has(text);
      else if (!/\s/.test(text)) values.push(text.split('=').slice(1).join('='));
    } else if (takesFiles || !/\s/.test(text)) {
      // A quoted variable behind the remote holds a branch, not an option.
      const namesBranch = program === 'git' && found[0]?.text === 'push' && found.length > 1;
      const isName = quoted === true && strange !== true && namesBranch;
      found.push({ text, sure: sure && !filled });
      if (text.includes(UNKNOWN) && !optionsEnded && !isName) loose.push(text);
    }
  }
  // `cargo +nightly test` picks a toolchain first.
  if (program === 'cargo' && found[0]?.text.startsWith('+')) found = found.slice(1);
  if (program === 'git' && found[0]?.text === 'send-pack') found[0].text = 'push';
  const rehearses =
    isRehearsal(program, texts, found[0]?.text ?? '') ||
    (found.length === 0 && flags.size === 1 && ASKS_ABOUT_ITSELF.some(flag => flags.has(flag)));
  if (PACKAGE_MANAGERS.has(program)) found = packageManagerOperands(program, found);
  const operands = found.map(operand => operand.text);
  const unsure = found.findIndex(operand => !operand.sure);
  if (program === 'git') {
    const [sub = ''] = operands;
    for (const flag of flagsFromSettings(sub, texts, at)) flags.add(flag);
    const overwrites = operands.some(arg => arg.startsWith('+')) || flags.has('mirror');
    if (sub === 'push' && overwrites) flags.add('force');
  }
  const branch = program === 'git' ? impliedBranch(operands, flags, at) : undefined;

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
  const editsInPlace =
    (program === 'sed' || program === 'perl') && [...flags].some(name => /^-?i/.test(name));
  if (editsInPlace) {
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
  const files = editsInPlace
    ? filteredFiles({ ...emptyStep(), program, operands, args: texts, flags })
    : operands;
  // These take a folder away with everything in it, asked to or not.
  const takesFolders = operands[0] === 'clean' || !/^(?:rm|git)$/.test(program);
  return {
    program,
    operations,
    operands,
    sureOperands: unsure === -1 ? operands.length : unsure,
    flags,
    args: texts,
    paths: [
      ...files,
      ...values,
      // Without a path, `git clean` goes through the folder it runs in.
      ...(program === 'git' && operands.join() === 'clean' ? ['.'] : []),
    ],
    implied,
    ...(at.stdin.length > 0 || at.feed ? { stdin: [...at.stdin, at.feed ?? ''] } : {}),
    ...(at.inputs.length > 0 ? { inputs: at.inputs } : {}),
    ...(partial ? { partial } : {}),
    ...(rehearses ? { rehearses } : {}),
    ...(branch === undefined ? {} : { branch }),
    ...(loose.length > 0 ? { loose } : {}),
    ...(openName ? { openName } : {}),
    ...(deletesFiles && (takesFolders || flags.has('recursive')) ? { removes: true } : {}),
  };
}

/** `lodash`, not `.`, `./pkg` or `requirements.txt`, which add nothing by name. */
function isPackageName(operand: string): boolean {
  return !/^[./~$]|\.(?:txt|toml|lock|whl|tgz|zip)$/.test(operand);
}

// npm takes the beginning of a command for the command when only one starts so.
const NPM_COMMANDS = [
  ...words(
    'access adduser audit bugs cache ci completion config dedupe deprecate diff dist-tag docs ' +
      'doctor edit exec explain explore find-dupes fund get help help-search init install ' +
      'install-ci-test install-test link ll login logout ls org outdated owner pack ping pkg ' +
      'prefix profile prune publish query rebuild repo restart root run-script sbom search set ' +
      'shrinkwrap star stars start stop team test token undeprecate uninstall unpublish unstar ' +
      'update version view whoami',
  ),
];

// Other spellings that are not short for anything.
const NPM_INSTALL = /^(?:add|ins(?:t(?:al?)?)?|isnt(?:al?|all)?)$/;

function npmCommand(text: string): string {
  if (NPM_INSTALL.test(text)) return 'i';
  if (text.length < 3) return text;
  const commands = NPM_COMMANDS.filter(command => command.startsWith(text));
  return commands.length === 1 ? commands[0]! : text;
}

/** `npm run test`, `npm t` and `npm test` are one operation; so are `add` and `install`. */
function packageManagerOperands(program: string, operands: Operand[]): Operand[] {
  const [given, ...rest] = operands;
  if (given === undefined) return operands;
  const text = program === 'npm' ? npmCommand(given.text) : given.text;
  const first = { ...given, text };
  if (/^(?:run|run-script|rum|urn)$/.test(text)) return rest;
  // `yarn workspace web test`, `yarn workspaces foreach run test`.
  if (text === 'workspace') return packageManagerOperands(program, rest.slice(1));
  if (text === 'workspaces') {
    return rest.slice(rest.findIndex(operand => operand.text === 'run') + 1);
  }
  const named = (...names: string[]) => [...names.map(name => ({ ...first, text: name })), ...rest];
  if (/^(?:t|tst)$/.test(text)) return named('test');
  if (/^(?:i|in|add)$/.test(text)) return named('install');
  if (/^(?:un|uninstall|rm|r|remove)$/.test(text)) return named('uninstall', 'delete');
  return [first, ...rest];
}

function readStep(side: ReadSide): Step {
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

/** Line breaks and tabs as `printf` and `echo -e` write them. */
const plain = (text: string): string => text.replace(/\\n/g, '\n').replace(/\\t/g, '\t');

/** What a command prints, when it only repeats text it was given. */
function printed({ words: said, stdin }: ReadCommand): string | undefined {
  const [program, ...args] = said.map(word => word.text);
  if (program === 'cat' && args.length === 0 && stdin.length > 0) return stdin.join('\n');
  if (program === 'printf') {
    const [format = '', ...values] = args;
    const filled = plain(format.replace(/%s/g, () => values.shift() ?? ''));
    return /[\\%]/.test(filled) || values.length > 0 ? undefined : filled;
  }
  if (program !== 'echo') return undefined;
  const text = args.filter((arg, index) => index > 0 || !/^-[neE]+$/.test(arg)).join(' ');
  const lines = plain(text);
  return /[\\%]/.test(lines) ? undefined : lines;
}

// Between a list of files and what is done with them, these leave some out.
const KEEPS_LINES = words('grep egrep fgrep rg head tail sort uniq tac shuf');

/** The files a command lists for the next one, as globs, where that can be told. */
function listed({ words: said, targets }: ReadCommand): string[] | undefined {
  const [program = '', ...args] = said.map(word => word.text);
  if (targets.length > 0) return undefined;
  if (program === 'find') {
    return args.some(arg => /^-(?:exec\w*|ok\w*|printf|delete|ls)$/.test(arg))
      ? undefined
      : foundBy(args).found;
  }
  if (program !== 'ls') return undefined;
  // With `-a` there are names among them that no glob takes in.
  if (args.some(arg => /^-[A-Za-z]*[aAf]|^--a(?:ll|lmost-all)$/.test(arg))) return undefined;
  const files = args.filter(arg => !arg.startsWith('-'));
  return files.length > 0 ? files.flatMap(file => [file, `${file}/*`]) : ['*'];
}

/**
 * Commands the shell does not get to, or not where they stand: behind `false
 * &&`, or in a function that nothing calls.
 */
function unreached(commands: ReadCommand[]): Set<number> {
  const found = new Set<number>();
  const names = commands.map(({ words: said }) => said.map(word => word.text));
  // How the command before ended, for the two whose end is known.
  let ended: boolean | undefined;
  let isDead = false;
  let isBranchDead = false;
  let body = 0;
  for (const [index, { separators }] of commands.entries()) {
    const said = names[index]!;
    const [first = ''] = said;
    const opened = separators.filter(sign => sign === '{').length;
    const closed = separators.filter(sign => sign === '}').length;
    const before = names[index - 1] ?? [];
    const definition = before[0] === 'function' ? before[1] : before.length === 1 ? before[0] : '';
    const defines =
      (before[0] === 'function' && opened > 0) || (separators[0] === '(' && separators[1] === ')');
    if (body > 0) body = Math.max(0, body + opened - closed);
    else if (defines && definition && !names.slice(index).some(([name]) => name === definition)) {
      body = Math.max(1, opened);
    }
    if (/^(?:else|elif|fi|done)$/.test(first)) isBranchDead = false;
    const last = separators.at(-1);
    if (last === '&&') isDead = ended === false;
    else if (last === '||') isDead = ended === true;
    else if (last !== '|' && last !== '|&') isDead = false;
    const program = said.find(word => !KEYWORD.test(word));
    if (!isDead) {
      ended =
        program === 'false' ? false : program === 'true' || program === ':' ? true : undefined;
      if (/^(?:if|while)$/.test(first) && ended === false) isBranchDead = true;
    }
    if (isDead || isBranchDead || body > 0) found.add(index);
  }
  return found;
}

const MAX_NESTING = 6;

/** The steps of a command as the shell would run it. */
export function stepsOfCommand(command: string, start: StepsStart = {}, depth = 0): Step[] {
  const commands = depth > MAX_NESTING ? undefined : readCommand(command, start);
  if (!commands) return [unreadStep(command)];
  const nested: Site['read'] = (inner, from) => stepsOfCommand(inner, from, depth + 1);
  let { settled = true } = start;
  const { trail = newTrail() } = start;
  const environments: string[] = [];
  const fed =
    start.fed ||
    commands.some(({ piped, stdin, inputs }) => piped || stdin.length > 0 || inputs.length > 0);
  const skipped = unreached(commands);
  let brings: string[] | undefined;
  return commands.flatMap((read, index) => {
    const before = commands[index - 1];
    const direct = read.piped && before && !before.piped && before.targets.length === 0;
    const feed = direct ? printed(before) : undefined;
    const surroundings = {
      ...{ settled, environments: [...environments], fed, trail },
      ...(feed === undefined ? {} : { feed }),
      ...(read.piped && brings ? { brings } : {}),
    };
    const at = { ...site(nested, read), ...surroundings };
    const steps = commandSteps(read.words, at);
    const own = steps.filter(step => step.program !== undefined && !step.hinted);
    const created = own.flatMap(environmentsOf);
    environments.push(...created);
    const sides = sideSteps(read, own);
    if (index < commands.length - 1) sides.push(...own.flatMap(linkSteps));
    noteFiles(read, own, at);
    noteNames(read, own, trail);
    noteBranch(read, own, trail);
    const passes = read.piped && KEEPS_LINES.has(read.words[0]?.text ?? '');
    if (!passes) brings = listed(read);
    settled &&=
      read.targets.length === 0 &&
      steps.every(step => step.wraps || created.length > 0 || LEAVES_FILES.has(step.program ?? ''));
    const all = [...steps, ...sides];
    return skipped.has(index) ? all.map(step => ({ ...step, skipped: true })) : all;
  });
}

// What these write is a copy of something the action does not show, or text it
// was given. A compiler or a formatter leaves a file that is still the project's.
const HANDS_OVER = words('tee dd cp mv ln install curl wget sponge');

/** Keeps what a command writes to a file, for when a later one runs that file. */
function noteFiles(read: ReadCommand, steps: Step[], at: Site): void {
  const { scripts } = at.trail;
  const directory = read.directories[0]!;
  const place = (path: string): string => absolutePath(path, directory);
  const note = (path: string, text: string | undefined): void => {
    const key = place(path);
    const known = scripts.get(key);
    // Whether it is written anew or added to does not show here.
    if (scripts.has(key) && (known === undefined || text === undefined))
      scripts.set(key, undefined);
    else scripts.set(key, [known, text].filter(Boolean).join('\n') || text);
  };
  const [target, ...others] = read.targets;
  if (target !== undefined) note(target, others.length === 0 ? printed(read) : undefined);
  for (const step of steps) {
    const { program = '', operands } = step;
    if (!HANDS_OVER.has(program)) continue;
    const { paths } = filesWritten(step, true, false);
    if (program === 'tee' || program === 'sponge') {
      const text = read.stdin.length > 0 ? read.stdin.join('\n') : at.feed;
      for (const path of paths) note(path, text);
      continue;
    }
    const [source = ''] = COPIES_FILES.has(program) && operands.length <= 2 ? operands : [];
    const onDisk = at.settled ? readSmallFile(place(source), MAX_SCRIPT_BYTES) : undefined;
    const text = source === '' ? undefined : (scripts.get(place(source)) ?? onDisk);
    for (const path of paths) if (path !== source) note(path, text);
  }
}

const COPIES_FILES = words('cp mv ln install');

/** Keeps the names that an alias, a link or a copy gives to a program. */
function noteNames(read: ReadCommand, steps: Step[], { names, scripts }: Trail): void {
  const directory = read.directories[0]!;
  const [first, ...definitions] = read.words;
  if (first?.text === 'alias') {
    for (const { text } of definitions) {
      const [, name, body] = /^([^=]+)=([^]*)$/.exec(text) ?? [];
      const inner =
        body === undefined ? undefined : readCommand(body, { directories: [directory] });
      if (name && inner?.length === 1) names.set(name, inner[0]!.words);
    }
  }
  if (first?.text === 'hash' && definitions[0]?.text === '-p' && definitions[2]) {
    names.set(definitions[2].text, [{ text: definitions[1]!.text }]);
  }
  for (const { program = '', operands } of steps) {
    const [source, target] = operands;
    if (!COPIES_FILES.has(program) || !source || !target || !startsProgram(source)) continue;
    const path = absolutePath(target, directory);
    names.set(path, [{ text: programName(source) }]);
    // Found through PATH if its folder is on it.
    names.set(basename(path), [{ text: programName(source) }]);
    scripts.delete(path);
  }
}

/** Keeps the branch that `git checkout` and `git switch` go to. */
function noteBranch(read: ReadCommand, steps: Step[], trail: Trail): void {
  for (const { program, operands, args = [] } of steps) {
    const [sub = '', first, ...others] = operands;
    if (program !== 'git' || !/^(?:checkout|switch)$/.test(sub)) continue;
    const given = args.slice(args.indexOf(sub) + 1);
    const [created] = optionValues(given, 'bBcC', 'create force-create orphan');
    if (created !== undefined) trail.branch = created;
    else if (first !== undefined && others.length === 0 && !given.includes('--')) {
      const isFile = existsSync(absolutePath(first, read.directories[0]));
      if (!isFile) trail.branch = first === '-' ? UNKNOWN : first;
    }
  }
}

/** A step that takes files away as part of something else. */
function removalStep(paths: string[]): Step {
  return {
    ...emptyStep(),
    operations: [{ parts: [stem('delete')] }],
    paths,
    implied: new Set(FILE_STEMS),
    removes: true,
  };
}

/** What a later command may do to a file under the name that a link has given it. */
function linkSteps({ program, operands, directories }: Step): Step[] {
  if (program !== 'ln') return [];
  const paths = operands.length > 1 ? operands.slice(0, -1) : operands;
  return [
    { ...editStep(paths, 'write'), writes: 'maybe' as const },
    readStep({ paths, reads: 'maybe' }),
  ].map(step => ({ ...step, directories, incidental: true }));
}

/** The files a simple command reads and writes besides what it is there for. */
function sideSteps(read: ReadCommand, steps: Step[]): Step[] {
  const { targets, inputs, directories, variables } = read;
  const sides: Step[] = [];
  const add = (step: Step, from: Partial<Step>): void => {
    const { directories: place = directories, except } = from;
    const left = except ? { except } : {};
    sides.push({ ...step, directories: place, variables, incidental: true, ...left });
  };
  if (targets.length > 0) add(editStep(targets, 'write'), {});
  if (inputs.length > 0) add(readStep({ paths: inputs, reads: 'yes' }), {});
  for (const step of steps) {
    const { program = '' } = step;
    const runsScript = INTERPRETERS.has(program);
    // What code writes is told from the code.
    const hasCode = step.code !== undefined || step.unread !== undefined;
    const mayWrite = !step.rehearses && (!hasCode || OPERAND_PROGRAMS.has(program));
    const written = mayWrite
      ? filesWritten(step, isFamiliar(program), runsScript)
      : { paths: [], sure: true };
    const moves = program === 'mv' ? { removes: true } : {};
    const doubt = written.sure ? {} : { writes: 'maybe' as const };
    if (written.paths.length > 0)
      add({ ...editStep(written.paths, 'write'), ...moves, ...doubt }, step);
    const removed = filesRemoved(step);
    if (removed.paths.length > 0) {
      add({ ...removalStep(removed.paths), ...(removed.sure ? {} : { writes: 'maybe' }) }, step);
    }
    const side = filesRead(step, SUBCOMMAND_PROGRAMS.has(program));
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
  const isPowershell = /^(?:powershell|pwsh)$/.test(tool);
  const readings = [isPowershell ? plainPowershell(text) : text];
  const unescaped = text.replace(/\\([\w./:@%+,=-])/g, '$1');
  if (unescaped !== text && !isPowershell) readings.push(unescaped);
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
  const { verb, sure = false } = mcpLook(action.tool!) ?? {};
  const step: Step = {
    ...proseStep(''),
    operations: names.flat().map(part => ({ parts: [part] })),
    paths: files,
    ...(verb ? { [sure ? 'looks' : 'mayLook']: stem(verb) } : {}),
  };
  if (files.length === 0 || sure) return [step];
  if (names.at(-1)?.some(part => EDIT_STEMS.includes(part)))
    return [step, editStep(files, 'write')];
  // What another tool does with a file its name does not say.
  return [
    step,
    { ...editStep(files, 'write'), writes: 'maybe' },
    readStep({ paths: files, reads: 'maybe' }),
  ];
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
    if (step.hinted || step.skipped) return [];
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

export { INTERPRETERS, OPERAND_PROGRAMS, SHELLS, TARGET_RUNNERS, words };
