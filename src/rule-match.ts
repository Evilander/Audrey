/**
 * Matching a written rule to the action an agent proposes.
 *
 * A must-follow memory is a sentence. Guard may only enforce it on the
 * actions it is about, so the sentence is compiled into constraints first:
 *
 *   - a prohibition: "never X", "don't X without Y", "use A instead of B",
 *     "only X when Y";
 *   - a prerequisite: "before X, do Y", "do Y before X".
 *
 * X is matched on what the action does, never on how similar the two texts
 * read. It can name a command (`git push --force`), a file or folder ("never
 * edit dist/"), or an operation in words ("deploy to production"), and every
 * word that narrows it has to be found in the action. `npm test` is not a
 * deploy because its arguments mention one, and a commit message is not a
 * command.
 *
 * A sentence with no such shape ("use tabs", "be concise") compiles to no
 * constraint. It is reported as unenforceable and never blocks anything.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { projectNamespace, projectRoot } from './project.js';
import { redact } from './redact.js';
import { profileShellCommand, shellCommandSegments, type ShellWord } from './shell-command.js';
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

/** What a rule says about something: a command, a file, or an operation in words. */
interface Target {
  /** The parts of a command the rule spells out; `a && b` has two. */
  commands: Step[];
  words: Array<{ stem: string; destination: boolean }>;
  flags: string[];
  paths: string[];
}

type Condition =
  | { kind: 'none' }
  /** Lifted by a flag on the command itself: "without --dry-run". */
  | { kind: 'flags'; flags: string[] }
  /** Lifted once these have been run. */
  | { kind: 'commands'; needs: Target[] }
  /** Lifted only by a person, which no log records. */
  | { kind: 'person' }
  /** Nothing Guard can check, so the rule is brought up and never holds. */
  | { kind: 'unknown' };

interface Constraint {
  targets: Target[];
  condition: Condition;
}

export interface CompiledRule {
  constraints: Constraint[];
}

interface OperationName {
  parts: string[];
  /** Someone's own name for a task, such as `deploy:prod`, not a tool's subcommand. */
  script?: boolean;
}

/** One simple command, edit, or described operation, reduced to what a rule can name. */
interface Step {
  program?: string;
  /** Names of the operation: a subcommand, a script, an MCP tool. */
  operations: OperationName[];
  operands: string[];
  /** How many leading operands no unfamiliar option could have taken as its value. */
  sureOperands: number;
  flags: Set<string>;
  paths: string[];
  /** Words that hold for the whole step, such as "file" for an edit. */
  implied: Set<string>;
  /** A description, whose every word may name the operation. */
  prose?: boolean;
  /** A program that only starts the next step, such as `sudo` or `npx`. */
  wraps?: boolean;
  /** Read back from a record that left some of its arguments out. */
  partial?: boolean;
  /** A file written as a side effect of a shell command: a redirect, a copy. */
  incidental?: boolean;
  /** The verb that makes an MCP call a look at something, as in `get_deployment`. */
  looks?: string;
}

/** What a rule says about an action, weakest first. */
export type RuleOutcome = 'unrelated' | 'met' | 'reminds' | 'asks' | 'blocks';

export interface RuleVerdict {
  outcome: RuleOutcome;
  advice?: string;
}

/**
 * Commands recorded in this project as commandOperations wrote them, either
 * all of the recent ones or those since a file was last edited.
 */
export type CommandHistory = (sinceLastEdit: boolean) => string[][];

const OUTCOMES: RuleOutcome[] = ['unrelated', 'met', 'reminds', 'asks', 'blocks'];
const MAX_RULE_CHARS = 2000;
const MAX_OPERATIONS = 24;
const MAX_OPERATION_CHARS = 160;
// Stands for what a record leaves out of a command.
const OMITTED = '…';
const RECORDED_FLAG = /^\w[\w-]+$/;

const words = (value: string): Set<string> => new Set(value.split(' '));

const SHELL_TOOLS = words(
  'bash shell sh zsh powershell pwsh terminal exec_command local_shell unified_exec',
);

// Program names that are not also everyday English words, so a rule can name
// them bare. The others count only in backticks or after "run".
const PROGRAMS = words(
  'git gh npm npx pnpm pnpx yarn bunx deno python python3 pip pip3 uv uvx poetry pipenv pytest ' +
    'vitest jest tsc eslint prettier cargo rustup docker docker-compose podman kubectl helm ' +
    'terraform tofu pulumi ansible-playbook aws gcloud vercel netlify wrangler flyctl heroku ' +
    'firebase supabase rm rmdir mv cp chmod chown curl wget ssh scp rsync sudo sed awk psql ' +
    'mysql sqlite3 redis-cli mongosh brew apt apt-get dnf yum systemctl launchctl crontab dd ' +
    'mkfs xcodebuild gradle mvn dotnet rake twine killall pkill ls cat grep mkdir echo',
);
const AMBIGUOUS_PROGRAMS = words(
  'node bun go make swift ruby perl bash sh zsh composer bundle rails nx turbo lerna prisma',
);
const SHELLS = words('bash sh zsh pwsh powershell');
const WRAPPERS = words(
  'sudo doas env time timeout gtimeout nice nohup command builtin exec xargs caffeinate',
);
// Wrappers that change what the command does. A rule that spells one out means
// it, where `env` or `npx` is only one of several ways to run the same thing.
const MODIFIERS = words('sudo doas xargs nohup nice caffeinate timeout gtimeout');
const PACKAGE_MANAGERS = words('npm pnpm yarn bun');
const INTERPRETERS = words('node bun deno python python3 ruby perl php bash sh zsh tsx ts-node');
const TARGET_RUNNERS = words('make just task rake gradle gradlew nx turbo');
// Every operand of these is a target of its own: `make lint test` runs both.
const MULTI_TARGET = words('make gradle gradlew turbo');
const TWO_LEVEL = words('gh aws gcloud az docker-compose');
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
  xargs: words('-I -n -P -L -s -d -E -a'),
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
const COPIERS = words('cp mv');
// Their operands are data, so a name found there is not what they do.
const OPERAND_PROGRAMS = words(
  'rm rmdir unlink trash mkdir touch cp mv ln chmod chown cat ls echo printf grep rg sed awk ' +
    'head tail find test open code vim nano tar zip unzip kill pkill killall curl wget ssh scp ' +
    'rsync cd export tee truncate sort jq diff dirname basename realpath readlink stat wc which ' +
    'file [ [[',
);

const DELETE_PROGRAMS = words('rm rmdir unlink trash');
const EDIT_VERBS = 'edit modify change touch write overwrite update alter rewrite patch'.split(' ');
// Words that name an operation wherever they stand, so writing one down says
// nothing else about the command.
const OPERATION_WORDS = words(
  'push commit deploy publish release delete drop destroy merge rebase reset install uninstall ' +
    'create add upgrade move rename kill stop restart start migrate rotate sign test build lint ' +
    'format typecheck tag amend squash force clean send post upload checkout switch revert',
);

// Words of the rule that say nothing about which action it means.
const FILLER = words(
  'a an the this that these those it its any all every some ever again directly manually hand ' +
    'yourself to into onto in inside on at of for from by with your my our you we i he she they ' +
    'agent agents claude codex run running runs use using used execute executing invoke call do ' +
    'doing be been being is are am was please make sure ensure always must should may can will ' +
    'and or script scripts command commands action actions repo repository project just also ' +
    'first anything something everything new more additional',
);
// Narrow a rule only when nothing else does: "the main branch" means main,
// "delete branches" means branches.
const SOFT_WORDS = words(
  'branch file folder directory dir package dependency library module code environment server',
);
const DESTINATION_WORDS = words('to into onto against on at');

// A name that contains one of these reports on the operation or rehearses it.
const REHEARSAL_WORDS = words(
  'test tests check lint verify validate dry plan preview mock docs notes list view show status ' +
    'readiness simulate build pre post',
);

const APPROVAL =
  /\b(?:ask(?:s|ed|ing)?|approv\w*|permission|consent|sign-?off|go-ahead|say so|tell(?:s|ing)? you|told|check(?:ing)? with (?:me|us))\b/i;
// These ask for a person only when one is named: `confirm it passes` is a check.
const CONFIRMATION = /\b(?:confirm\w*|review\w*)\b/i;
const PERSON =
  /\b(?:I|me|us|my|someone|(?:an?|another|the) (?:user|owner|maintainer|reviewer|human|person|teammate|team))\b/i;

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
// Activities a condition can name without spelling out the command.
const ACTIVITIES = words('test lint typecheck format build');
const NEGLECT = /^(?:always )?(?:skip|omit|ignore|bypass|don't (?:bother|need)|no need)\b/i;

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

function stem(word: string): string {
  const base = baseForm(word);
  return SYNONYM_FORMS.get(base) ?? base;
}

const stems = (value: Iterable<string>): Set<string> => new Set([...value].map(stem));
const SOFT = stems(SOFT_WORDS);
const REHEARSAL = stems(REHEARSAL_WORDS);
const ACTIVITY_STEMS = stems(ACTIVITIES);
const EDIT_STEMS = EDIT_VERBS.map(stem);
const PACKAGE_STEMS = ['package', 'dependency', 'library', 'module'].map(stem);
const FILE_STEMS = ['file', 'code', 'folder', 'directory', 'dir'].map(stem);

/** Two words that name one thing are read as one, in rules and in names alike. */
function joinCompounds(text: string): string {
  return text
    .replace(/\bpull[-_ ]requests?\b|\bPRs\b/gi, 'pr')
    .replace(/\b(?:open|raise|raising)(?:ing)?((?: (?:a|the|any|new))* pr)\b/gi, 'create$1')
    .replace(/\btype[-_ ]check(ing|s)?\b/gi, 'typecheck');
}

/** `deleteCustomer-data.js` -> delete, customer, data. */
function nameParts(name: string): string[] {
  return joinCompounds(name)
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(stem);
}

function isPathLike(token: string): boolean {
  return (
    /[\\/*]/.test(token) ||
    /^(?:\.{1,2}|~|\.[a-z].*)$/i.test(token) ||
    /\w\.[a-z][a-z0-9]{0,7}$/i.test(token)
  );
}

function programName(token: string): string {
  return (token.split(/[\\/]/).pop() ?? token).replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
}

/**
 * `--force=x` -> force; `-rf` -> recursive, force. Any other single-dash word
 * keeps its dash: it may be a flag with its value attached, as in `-pSECRET`.
 */
function flagNames(token: string): string[] {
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

/** Drops the options a program takes before its first operand, with their values. */
function skipOptions(program: string, args: ShellWord[]): ShellWord[] {
  let rest = args;
  while (rest[0]?.text.startsWith('-')) {
    rest = rest.slice(VALUE_OPTIONS[program]?.has(rest[0].text) ? 2 : 1);
  }
  return rest;
}

/** Turns the words of one simple command into the steps it takes, wrappers first. */
function commandSteps(input: ShellWord[]): Step[] {
  const steps: Step[] = [];
  let rest = [...input];
  for (;;) {
    const head = rest[0];
    if (!head) return steps;
    if (!head.quoted && /^(?:!|if|then|else|elif|while|until|do)$/.test(head.text)) {
      rest = rest.slice(1);
      continue;
    }
    if (/^[A-Za-z_]\w*=/.test(head.text)) {
      rest = rest.slice(1);
      continue;
    }
    const program = programName(head.text);
    if (WRAPPERS.has(program)) {
      steps.push({ ...commandStep(program, []), wraps: true });
      rest = skipOptions(program, rest.slice(1));
      // `timeout 60 npm test`: the first operand is the limit.
      if (/^g?timeout$/.test(program)) rest = rest.slice(1);
      continue;
    }
    const inner = wrappedCommand(program, rest.slice(1));
    if (inner) {
      steps.push({ ...commandStep(program, []), wraps: true });
      if (typeof inner === 'string') return [...steps, ...stepsOfCommand(inner)];
      rest = inner;
      continue;
    }
    steps.push(commandStep(program, rest.slice(1)));
    return steps;
  }
}

/** The command that `bash -c`, `npx`, `uv run` and the like hand over to. */
function wrappedCommand(program: string, args: ShellWord[]): string | ShellWord[] | undefined {
  if (SHELLS.has(program)) {
    const index = args.findIndex(arg => /^-[a-z]*c$/.test(arg.text));
    return index === -1 ? undefined : args[index + 1]?.text;
  }
  if (program === 'eval') return args.map(arg => arg.text).join(' ');
  if (/^python3?$/.test(program) && args[0]?.text === '-m') return args.slice(1);
  let rest = skipOptions(program, args);
  if (!/^(?:npx|bunx|pnpx|uvx)$/.test(program)) {
    const sub = rest[0]?.text ?? '';
    const runs =
      (PACKAGE_MANAGERS.has(program) && /^(?:exec|dlx|x)$/.test(sub)) ||
      (/^(?:uv|poetry|pipenv)$/.test(program) && sub === 'run') ||
      (program === 'bundle' && sub === 'exec');
    if (!runs) return undefined;
    rest = rest.slice(rest[1]?.text === '--' ? 2 : 1);
  }
  const target = rest[0];
  if (!target) return undefined;
  const at = target.text.lastIndexOf('@');
  return [{ ...target, text: at > 0 ? target.text.slice(0, at) : target.text }, ...rest.slice(1)];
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
  /** False after an unfamiliar option, whose value this may be. */
  sure: boolean;
}

function commandStep(program: string, args: ShellWord[]): Step {
  const flags = new Set<string>();
  const values: string[] = [];
  let found: Operand[] = [];
  let sure = true;
  let partial = false;
  const takesValue = (option: string): boolean =>
    program === 'git' && found.length > 0
      ? false
      : [program, `${program} ${found[0]?.text}`].some(key => VALUE_OPTIONS[key]?.has(option));
  for (let i = 0; i < args.length; i++) {
    const { text } = args[i]!;
    if (text === OMITTED) partial = true;
    else if (takesValue(text)) {
      for (const name of flagNames(text)) flags.add(name);
      values.push(args[++i]?.text ?? '');
    } else if (text !== '-' && text.startsWith('-')) {
      if (/^--dry-run=(?:false|none)$/.test(text)) continue;
      for (const name of flagNames(text)) flags.add(name);
      if (MESSAGE_FLAGS.has(text)) i++;
      else if (!text.includes('=')) sure &&= SWITCHES.has(text);
      else if (!/\s/.test(text)) values.push(text.split('=').slice(1).join('='));
    } else if (!/\s/.test(text)) found.push({ text, sure });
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
  if (INTERPRETERS.has(program)) {
    // After `-e code` the operands are what the code works on, not a script.
    const inline = args.some(({ text }) => /^(?:-[a-z]*[ce]|--eval|--print)$/i.test(text));
    if (operands[0] && !inline) names.push(basename(operands[0]));
  } else if (TARGET_RUNNERS.has(program)) {
    // `make check` is what makefiles call running the tests.
    names.push(...operands.map(name => (program === 'make' && name === 'check' ? 'test' : name)));
  } else {
    const depth = operationDepth({ program, operands });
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
  if (DELETE_PROGRAMS.has(program) || deletesRef) operations.push({ parts: [stem('delete')] });
  if (DELETE_PROGRAMS.has(program)) for (const word of FILE_STEMS) implied.add(word);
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
  return {
    program,
    operations,
    operands,
    sureOperands: unsure === -1 ? operands.length : unsure,
    flags,
    paths: [...operands, ...values],
    implied,
    ...(partial ? { partial } : {}),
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
  if (!COPIERS.has(program) || operands.length < 2) return [];
  const sources = operands.slice(0, -1);
  const target = operands.at(-1)!;
  const intoFolder = sources.length > 1 || /(?:^|\/)\.{0,2}$/.test(target);
  const written = intoFolder ? sources.map(source => `${target}/${basename(source)}`) : [];
  return [target, ...written, ...(program === 'mv' ? sources : [])];
}

function stepsOfCommand(command: string): Step[] {
  return shellCommandSegments(command).flatMap(({ words: segment, targets }) => {
    const steps = commandSteps(segment);
    const written = [...targets, ...steps.flatMap(copiedPaths)];
    if (written.length > 0) steps.push({ ...editStep(written, 'write'), incidental: true });
    return steps;
  });
}

function proseStep(text: string): Step {
  const clause = text.split(
    /\b(?:before|after|without|with|because|so that|until|unless)\b|[,;]/i,
  )[0]!;
  const operands = clause.split(/\s+/).filter(Boolean);
  return {
    operations: operands.map(operand => ({ parts: nameParts(operand) })),
    operands,
    sureOperands: 0,
    flags: new Set(),
    paths: operands,
    implied: new Set(),
    prose: true,
  };
}

function editStep(files: string[], tool: string): Step {
  const verbs = tool === 'write' ? [...EDIT_STEMS, stem('create')] : EDIT_STEMS;
  return {
    operations: verbs.map(verb => ({ parts: [verb] })),
    operands: [],
    sureOperands: 0,
    flags: new Set(),
    paths: files,
    implied: new Set(FILE_STEMS),
  };
}

function stepsOfAction(action: RuleAction): Step[] {
  const tool = action.tool?.toLowerCase() ?? '';
  const files = action.files ?? [];
  const text = action.command ?? action.action;
  if (EDIT_TOOLS.has(tool)) {
    const patched = [...text.matchAll(/\*\*\* (?:(?:Add|Update|Delete) File|Move to): (\S+)/g)];
    return [editStep([...files, ...patched.map(match => match[1]!)], tool)];
  }
  if (tool.startsWith('mcp__')) {
    const names = action.tool!.split('__').slice(1).map(nameParts);
    const operations = names.flat().map(part => ({ parts: [part] }));
    const verb = mcpReadingVerb(action.tool!);
    const step: Step = {
      ...proseStep(''),
      operations,
      paths: files,
      ...(verb ? { looks: stem(verb) } : {}),
    };
    const writes = !verb && names.at(-1)?.some(part => EDIT_STEMS.includes(part));
    return writes && files.length > 0 ? [step, editStep(files, 'write')] : [step];
  }

  const steps = stepsOfCommand(text);
  // Callers outside the hooks may name the operation as the tool, or describe
  // the action instead of quoting a command.
  if (tool && !SHELL_TOOLS.has(tool) && tool !== 'guard') steps.push(...stepsOfCommand(tool));
  const first = programName(action.action.trim().split(/\s+/)[0] ?? '');
  const readsAsProse =
    !PROGRAMS.has(first) &&
    !WRAPPERS.has(first) &&
    !INTERPRETERS.has(first) &&
    !/[|&;<>$`=]|\s--?\w/.test(action.action);
  if (readsAsProse) steps.push(proseStep(action.action));
  return steps;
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
  if (EDIT_TOOLS.has(tool) || tool.startsWith('mcp__')) return [];
  const operations = stepsOfAction(action).flatMap(step => {
    const { program, operands, sureOperands } = step;
    if (program === undefined || (step.wraps && !MODIFIERS.has(program))) return [];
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

/** Whether the shell classifier recognises the whole action as read-only. */
export function isReadOnlyShellAction(action: RuleAction): boolean {
  if (!SHELL_TOOLS.has(action.tool?.toLowerCase() ?? '')) return false;
  return profileShellCommand(action.command ?? action.action, { tool: action.tool }).readOnly;
}

/** Projects the files of an edit belong to, which need not be where the agent stands. */
export function editedProjects(action: RuleAction): string[] {
  if (!EDIT_TOOLS.has(action.tool?.toLowerCase() ?? '')) return [];
  const directories = stepsOfAction(action)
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

const COMMAND_MARK = /^⟦(\d+)⟧$/;
const PHRASE_BREAK = words(
  'before without in on unless until because since first after when and or nor then to if for ' +
    'while from with instead rather not never as at by is are must should will has have passes ' +
    'pass succeeds again directly under over into against during every each always the this ' +
    'that your my our a an any it',
);

/**
 * The parts of a command a rule spells out that an action has to contain. What
 * only starts another program (`npx`, `env`) is one way of several to run it.
 */
function ruleCommand(command: string): Step[] {
  const steps = stepsOfCommand(command).filter(step => step.program !== undefined);
  const named = steps.filter(step => !step.wraps || MODIFIERS.has(step.program!));
  return named.length > 0 ? named : steps.slice(-1);
}

const isProgram = (word: string): boolean => PROGRAMS.has(word) || AMBIGUOUS_PROGRAMS.has(word);
// Everything after the word but its closing punctuation. A lone `.` is an operand.
const unpunctuated = (token: string): string =>
  /^\.{1,2}(?=[)"',;:!?]*$)/.exec(token)?.[0] ?? token.replace(/[)"',;:.!?]+$/, '');

/** Takes the commands a rule spells out, leaving a mark where each one stood. */
function extractCommands(text: string): { text: string; commands: Step[][] } {
  const commands: Step[][] = [];
  const mark = (command: string): string | undefined => {
    const steps = ruleCommand(command);
    if (steps.length === 0) return undefined;
    commands.push(steps);
    return `⟦${commands.length - 1}⟧`;
  };
  const quoted = text.replace(/`([^`]+)`|"([^"]+)"/g, (match, code?: string, quote?: string) => {
    const inner = (code ?? quote ?? '').trim();
    const program = programName(inner.split(/\s+/)[0] ?? '');
    const named = PROGRAMS.has(program) || (AMBIGUOUS_PROGRAMS.has(program) && inner !== program);
    return (named ? mark(inner) : undefined) ?? (code !== undefined ? inner : match);
  });

  const tokens = quoted.split(/(\s+)/);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const bare = token.replace(/^[("']+|[)"',;:.!?]+$/g, '');
    const previous = out.filter(part => part.trim()).at(-1) ?? '';
    const startsCommand =
      PROGRAMS.has(bare) ||
      (AMBIGUOUS_PROGRAMS.has(bare) && /^(?:run|running|execute|executing)$/i.test(previous));
    if (!startsCommand) {
      out.push(token);
      continue;
    }
    const command = [bare];
    // Where the simple command being read starts, for `curl … | sh`.
    let start = 0;
    let end = i;
    let ended = token !== bare && /[)"',;:.!?]$/.test(token);
    while (!ended && end + 2 < tokens.length) {
      const next = tokens[end + 2]!;
      const joined = unpunctuated(tokens[end + 4] ?? '');
      if (/^(?:\||&&)$/.test(next) && isProgram(joined)) {
        command.push(next, joined);
        start = command.length - 1;
        end += 4;
        ended = joined !== tokens[end];
        continue;
      }
      const word = unpunctuated(next);
      const operands = command.slice(start + 1).filter(part => !part.startsWith('-')).length;
      const accepted =
        word.startsWith('-') ||
        /^\.{1,2}$|[:/@=]|\w\.\w/.test(word) ||
        operands === 0 ||
        command.at(-1) === 'run' ||
        (TWO_LEVEL.has(command[start]!) && operands === 1);
      if (!word || PHRASE_BREAK.has(word.toLowerCase()) || !accepted || COMMAND_MARK.test(word))
        break;
      command.push(word);
      end += 2;
      ended = word !== next;
    }
    const last = tokens[end]!;
    const trailing = last.slice(
      end === i ? last.indexOf(bare) + bare.length : unpunctuated(last).length,
    );
    out.push((mark(command.join(' ')) ?? command.join(' ')) + trailing);
    i = end;
  }
  return { text: out.join(''), commands };
}

function parseTarget(text: string, commands: Step[][]): Target {
  const target: Target = { commands: [], words: [], flags: [], paths: [] };
  let destination = false;
  const tokens = text.split(/\s+/);
  for (const [index, raw] of tokens.entries()) {
    const token = raw.replace(/^["'(]+|["'),;:.!?]+$/g, '');
    if (!token) continue;
    const mark = COMMAND_MARK.exec(token);
    if (mark) {
      target.commands = commands[Number(mark[1])] ?? [];
      continue;
    }
    if (/^--?[a-z]/i.test(token)) {
      target.flags.push(...flagNames(token));
      continue;
    }
    if (isPathLike(token)) {
      const kind = /^\.\w+$/.test(token) && /^files\b/i.test(tokens[index + 1] ?? '');
      target.paths.push(kind ? `${token}${KIND_OF_FILE}` : token);
      continue;
    }
    for (const word of token.split(/[^A-Za-z0-9]+/).filter(Boolean)) {
      if (DESTINATION_WORDS.has(word.toLowerCase())) destination = true;
      if (!FILLER.has(word.toLowerCase())) target.words.push({ stem: stem(word), destination });
    }
  }
  const hard = target.words.filter(word => !SOFT.has(word.stem));
  // The first word is the operation. A soft word narrows it only when
  // nothing else does.
  if (hard.length > 1 || target.paths.length > 0 || target.commands.length > 0) {
    target.words = hard;
  }
  return target;
}

function isEmpty(target: Target): boolean {
  return (
    target.commands.length === 0 &&
    target.flags.length === 0 &&
    !target.words.some(word => !SOFT.has(word.stem))
  );
}

const OPERATION_VERBS = stems([...EDIT_VERBS, ...OPERATION_WORDS]);
// What follows one of these after a comma is a new instruction, not one more
// thing the rule is about.
const NEW_INSTRUCTION =
  /^(?:always|use|run|do|make|instead|but|so|only|then|it|they|we|you|i|that|this|which|as|ask|get|check|just|prefer|rather|even|especially|not)\b/i;

/** "commit, push or deploy to main" -> three targets, each keeping "to main". */
function parseTargets(text: string, commands: Step[][], context = ''): Target[] {
  const pieces: string[] = [];
  for (const piece of text.split(/\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and\/or|and|or|nor)\s+/i)) {
    if (!piece.trim()) continue;
    if (pieces.length > 0 && NEW_INSTRUCTION.test(piece)) break;
    pieces.push(piece.trim());
  }
  const head = pieces[0]?.split(/\s+/).find(word => !FILLER.has(word.toLowerCase()));
  const tail = /\s(?:to|into|onto|on|in|from)\s.*$/i.exec(pieces.at(-1) ?? '')?.[0] ?? '';
  return pieces
    .map((piece, index) => {
      const target = parseTarget(piece, commands);
      const startsNew =
        target.commands.length > 0 ||
        (target.words[0] !== undefined && OPERATION_VERBS.has(target.words[0].stem));
      const bare = target.words.length <= 1 && target.paths.length === 0;
      const shared = index < pieces.length - 1 && bare ? tail : '';
      const verb = index > 0 && !startsNew && head ? `${head} ` : '';
      return parseTarget(`${verb}${piece}${shared} ${context}`, commands);
    })
    .filter(target => !isEmpty(target));
}

function parseCondition(text: string, commands: Step[][]): Condition {
  if (APPROVAL.test(text) || (CONFIRMATION.test(text) && PERSON.test(text))) {
    return { kind: 'person' };
  }
  const needs = [...text.matchAll(/⟦(\d+)⟧/g)].map((match): Target => ({
    commands: commands[Number(match[1])] ?? [],
    words: [],
    flags: [],
    paths: [],
  }));
  if (needs.length === 0) {
    const flags = [...text.matchAll(/(?:^|\s)(--?[a-z][\w-]*)/gi)].flatMap(m => flagNames(m[1]!));
    if (flags.length > 0) return { kind: 'flags', flags };
    const activity = text
      .split(/[^A-Za-z]+/)
      .map(stem)
      .find(word => ACTIVITY_STEMS.has(word));
    if (!activity) return { kind: 'unknown' };
    needs.push({
      commands: [],
      words: [{ stem: activity, destination: false }],
      flags: [],
      paths: [],
    });
  }
  return { kind: 'commands', needs };
}

/** Whether what a rule is about is running the tests, the linter or another such check. */
function isActivity({ commands, words: named }: Target): boolean {
  const operations = commands.at(-1)?.operations.flatMap(({ parts }) => parts) ?? [];
  return [...operations, ...named.slice(0, 1).map(word => word.stem)].some(name =>
    ACTIVITY_STEMS.has(name),
  );
}

const NEGATION =
  /^(?:no|stop|avoid|refrain from)\s+|\b(?:never(?: ever)?|(?:do not|don't|dont|must not|mustn't|should not|shouldn't|may not|can ?not|can't)(?: ever)?|no longer)\b\s*/i;
const EXCEPTION =
  /^(.*?)\s*,?\s*\b(without|unless|until|before|prior to|except (?:when|if|after|with)|if|when|whenever|while|during)\b\s+(.+)$/i;
const NOT_A_CONDITION = /^(?:if|when|whenever|while|during)$/i;

function compileSentence(sentence: string, commands: Step[][]): Constraint[] {
  const text = sentence
    .replace(/\s*\((?:[^)]*)\)/g, '')
    .replace(/\s*,?\s*\b(?:because|so that|otherwise|in order to|since)\b.*$/i, '')
    .replace(/\b(?:never|do not|don't|dont) (?:forget|fail|neglect) to\b/i, 'always')
    .replace(/[.!?;]+$/, '')
    .trim();
  const forbid = (targets: Target[], condition: Condition): Constraint[] =>
    targets.length > 0 ? [{ targets, condition }] : [];

  const only =
    /^(?:you (?:may|can|should|must) )?only\s+(.+?)\s+(?:when|if|after|once|with|unless)\s+(.+)$/i.exec(
      text,
    );
  if (only) return forbid(parseTargets(only[1]!, commands), parseCondition(only[2]!, commands));

  const negation = NEGATION.exec(text);
  if (negation) {
    // "In production, never ..." narrows the rule; "use rg, never ..." does not.
    const context = text
      .slice(0, negation.index)
      .split(',')
      .filter(clause => !NEW_INSTRUCTION.test(clause.trim()))
      .join(' ');
    let rest = text
      .slice(negation.index + negation[0].length)
      .replace(/^(?:want|like|need) (?:you|agents?|claude|codex) to\s+/i, '');
    // "You don't need to run the tests" forbids nothing.
    if (/^(?:need|have|bother)\b/i.test(rest)) return [];
    let condition: Condition = { kind: 'none' };
    const exception = EXCEPTION.exec(rest);
    if (exception) {
      rest = exception[1]!;
      condition = NOT_A_CONDITION.test(exception[2]!)
        ? { kind: 'unknown' }
        : parseCondition(exception[3]!, commands);
    }
    // "Anything outside src/" is the opposite of src/, which no target says.
    if (/\b(?:outside|except|other than|apart from|besides|anything but|only)\b/i.test(rest))
      return [];
    const targets = parseTargets(rest, commands, context);
    // "Don't run the tests before committing" waives them; no commit lifts that.
    const waives = /^(?:before|prior to)$/i.test(exception?.[2] ?? '');
    if (waives && condition.kind === 'unknown' && targets.some(isActivity)) return [];
    return forbid(targets, condition);
  }

  const replaced =
    /\b(?:use|prefers?|run)\s+[^,]+?,?\s+(?:instead of|rather than|over|not)\s+(.+)$/i.exec(text);
  if (replaced) {
    const targets = parseTargets(replaced[1]!, commands);
    return forbid(
      targets.filter(target => target.commands.length > 0),
      { kind: 'none' },
    );
  }

  const leading =
    /^(?:always )?(?:right |immediately )?(?:before|prior to)\s+(.+?),\s*(.+)$/i.exec(text) ??
    /^(?:always )?(?:before|prior to)\s+(.+?)\s+((?:always|you must|must|run|ensure|check|verify|ask|get|confirm)\b.+)$/i.exec(
      text,
    ) ??
    /^(?:when|whenever|if|every time)\s+(?:you |we )?(.+?),\s*(.*\bfirst\b.*)$/i.exec(text);
  const trailing = /^(.+?)\s+(?:before|prior to)\s+(.+)$/i.exec(text);
  const required =
    /^(?:every |each |all )?(.+?)\s+(?:must|should|needs? to|ha(?:ve|s) to|requires?|needs?)\s+(.+)$/i.exec(
      text,
    );
  const pair = leading
    ? { target: leading[1]!, need: leading[2]! }
    : trailing
      ? { target: trailing[2]!, need: trailing[1]! }
      : required
        ? { target: required[1]!, need: required[2]! }
        : undefined;
  // "Skip the tests before committing" asks for the opposite of a prerequisite.
  if (!pair || NEGLECT.test(pair.need)) return [];
  let condition = parseCondition(pair.need, commands);
  // A flag named here belongs to the step before, which this one cannot show.
  if (condition.kind === 'flags') condition = { kind: 'unknown' };
  // "Deploys must be quick" states a wish; without a named step, an approval
  // or an order there is nothing to hold the action to.
  if (!leading && !trailing && condition.kind === 'unknown' && !/\bfirst$/i.test(text)) return [];
  return forbid(parseTargets(pair.target, commands), condition);
}

const LABEL =
  /^[^:.⟦]{0,80}\b(?:rule|must-follow|policy|important|reminder|remember|note|warning|action|procedure|instruction|convention)\b[^:.⟦]{0,20}:\s+/i;
const LEAD_IN =
  /^(?:from now on|going forward|please|remember(?: that)?|always remember|also|and)\b[,:\s]*/i;

export function compileRule(content: string): CompiledRule {
  const plain = content
    .slice(0, MAX_RULE_CHARS)
    .replace(/[⟦⟧]/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n\s*/g, '\n')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"');
  const { text, commands } = extractCommands(joinCompounds(plain));
  const constraints = text
    .split(
      /(?<=[.!?;])\s+|\n+|\s+[—–-]\s+|\s*,?\s+(?:and|but|or)\s+(?=(?:never|do not|don't|always)\b)/i,
    )
    .map(sentence => {
      let rest = sentence.trim().replace(LABEL, '');
      while (LEAD_IN.test(rest)) rest = rest.replace(LEAD_IN, '');
      return rest;
    })
    .filter(Boolean)
    .flatMap(sentence => compileSentence(sentence, commands));
  return { constraints };
}

const KIND_OF_FILE = ' files';

/** Paths as a rule and an action can both be read: `/` between parts, `~` and drives spelled out. */
function normalizePath(path: string): string {
  return path
    .replace(/^(?:~|\$HOME|\$\{HOME\})(?=[\\/])/, homedir)
    .replace(/[\\/]+/g, '/')
    .replace(/^[A-Z]:/, drive => drive.toLowerCase())
    .replace(/^\.\//, '');
}

/**
 * Matches `*` within a folder and `**` across them, from the start of any part
 * of the path to its end. It follows every way through the pattern at once: a
 * regular expression retries them one by one, and a dozen stars take minutes.
 */
function globMatches(glob: string, path: string): boolean {
  const parts = glob.match(/\*\*\/?|[^]/g) ?? [];
  const reach = (states: Set<number>, state: number): void => {
    states.add(state);
    if (parts[state]?.startsWith('*')) reach(states, state + 1);
  };
  let live = new Set<number>();
  let previous = '/';
  for (const char of path) {
    if (previous === '/') reach(live, 0);
    const next = new Set<number>();
    for (const state of live) {
      const part = parts[state];
      if (part?.startsWith('**') || (part === '*' && char !== '/')) reach(next, state);
      else if (part === char) reach(next, state + 1);
    }
    live = next;
    previous = char;
  }
  return live.has(parts.length);
}

function pathMatches(pattern: string, path: string): boolean {
  // `/`, `~`, `.` and `*` name one place. Read as a prefix or a glob, a rule
  // about `rm -rf /` would cover every absolute path.
  if (!/\w/.test(pattern.replace(/^\$\{?HOME\}?/, '~'))) {
    const place = (value: string) => value.replace(/\\/g, '/').replace(/(?<=.)\/+$/, '');
    return place(pattern) === place(path);
  }
  const candidate = normalizePath(path);
  if (pattern.endsWith(KIND_OF_FILE)) {
    // `.env files` are .env and .env.local; `.sql files` are named *.sql.
    const kind = pattern.slice(0, -KIND_OF_FILE.length);
    const name = basename(candidate);
    return name.endsWith(kind) || name.startsWith(`${kind}.`);
  }
  const wanted = normalizePath(pattern).replace(/\/(?:\*\*?)?$/, '');
  if (wanted.includes('*')) return globMatches(wanted, candidate);
  return `/${candidate}/`.includes(`/${wanted.replace(/^\//, '')}/`);
}

/**
 * Whether a name is this operation and not one that only mentions it. A tool's
 * subcommand has to be named in full: `git merge-base` merges nothing. A script
 * may qualify the operation, as `deploy:prod` does and `check-deploy-docs` does not.
 */
function namesOperation(name: OperationName, word: string, targetStems: Set<string>): boolean {
  const { parts, script } = name;
  if (!script) return parts.includes(word) && parts.every(part => targetStems.has(part));
  if (parts[0] !== word && parts.at(-1) !== word) return false;
  return parts.length === 1 || !parts.some(part => REHEARSAL.has(part) && !targetStems.has(part));
}

/** Every part of an argument has to be in the rule: `main`, not `fix-main-menu`. */
function argumentCovers(step: Step, word: string, targetStems: Set<string>): boolean {
  return step.paths
    .flatMap(path => path.replace(/^\+/, '').split(/[\\/:=@]+/))
    .map(nameParts)
    .some(parts => parts.includes(word) && parts.every(p => targetStems.has(p) || SOFT.has(p)));
}

function sameCommand(wanted: Step, step: Step): boolean {
  if (wanted.program !== step.program) return false;
  // What a record left out cannot count against it: Guard would wait for a
  // command it has already seen.
  const omitted = step.partial === true;
  const hasFlag = (flag: string) => step.flags.has(flag) || (omitted && !RECORDED_FLAG.test(flag));
  if (![...wanted.flags].every(hasFlag)) return false;
  const [first, ...rest] = wanted.operands.map(operand => operand.toLowerCase());
  if (first === undefined) return true;
  const operands = step.operands.map(operand => operand.toLowerCase());
  if (operands.length === 0) return omitted;
  const named = TARGET_RUNNERS.has(step.program!) ? operands : operands.slice(0, 1);
  const same = (a: string, b: string) => a === b || (isPathLike(a) && pathMatches(a, b));
  return (
    named.some(operand => stem(first) === stem(operand) || same(first, operand)) &&
    (omitted || rest.every(operand => operands.some(candidate => same(operand, candidate))))
  );
}

/** `--prod` says production; every `--force...` spelling is a force. */
function namesFlag(flag: string, word: string): boolean {
  return stem(flag) === word || (word === stem('force') && flag.startsWith('force'));
}

/** Whether the parts of a command a rule spells out ran in order, the last at `index`. */
function matchesCommands(parts: Step[], steps: Step[], index: number): boolean {
  const last = parts.at(-1);
  if (last === undefined) return true;
  if (!sameCommand(last, steps[index]!)) return false;
  let at = index;
  return parts
    .slice(0, -1)
    .reverse()
    .every(part => {
      do at -= 1;
      while (at >= 0 && !sameCommand(part, steps[at]!));
      return at >= 0;
    });
}

function matchesStep(target: Target, steps: Step[], index: number, places: Set<string>): boolean {
  const step = steps[index]!;
  const targetStems = new Set(target.words.map(word => word.stem));
  if (step.looks !== undefined && !targetStems.has(step.looks)) return false;
  // `npm test > run.log` writes a file, but only a rule about that file means it.
  if (step.incidental && target.paths.length === 0) {
    const specific = target.words.some(({ stem: word }) => {
      return !SOFT.has(word) && !step.operations.some(({ parts }) => parts.includes(word));
    });
    if (!specific) return false;
  }
  const wantedFlags = [...target.flags, ...target.commands.flatMap(part => [...part.flags])];
  const rehearses = step.flags.has('dry-run') || step.flags.has('help');
  if (rehearses && !wantedFlags.some(flag => flag === 'dry-run' || flag === 'help')) return false;
  if (!matchesCommands(target.commands, steps, index)) return false;
  if (!target.flags.every(flag => step.flags.has(flag))) return false;
  if (!target.paths.every(path => step.paths.some(candidate => pathMatches(path, candidate)))) {
    return false;
  }
  // `gh release view` is not a release; `make test release` runs one.
  const looksOn =
    !step.prose &&
    step.operations.some(
      ({ parts, script }, place) =>
        (place === 0 || !script) &&
        parts.length === 1 &&
        REHEARSAL.has(parts[0]!) &&
        !targetStems.has(parts[0]!),
    );
  let operationNamed = target.commands.length > 0 || target.words.length === 0;
  for (const word of target.words) {
    const operation =
      !looksOn &&
      step.operations.some(name =>
        step.prose ? name.parts.includes(word.stem) : namesOperation(name, word.stem, targetStems),
      );
    if (operation) {
      operationNamed = true;
      continue;
    }
    if ([...step.flags].some(flag => namesFlag(flag, word.stem))) continue;
    if (step.implied.has(word.stem)) continue;
    if (argumentCovers(step, word.stem, targetStems)) continue;
    if (!word.destination && places.has(word.stem)) continue;
    return false;
  }
  return operationNamed;
}

function anyMatch(target: Target, steps: Step[]): boolean {
  return steps.some((_, index) => matchesStep(target, steps, index, new Set()));
}

/** Whether every prerequisite ran earlier in this action or in one recorded before it. */
function prerequisitesMet(needs: Target[], earlier: Step[], recorded: () => string[][]): boolean {
  let pending = needs.filter(need => !anyMatch(need, earlier));
  if (pending.length === 0) return true;
  for (const commands of recorded()) {
    const steps = commands.flatMap(stepsOfCommand);
    pending = pending.filter(need => !anyMatch(need, steps));
    if (pending.length === 0) return true;
  }
  return false;
}

const FORBIDDEN =
  'A must-follow rule forbids this action. Take another route, or ask the user to change the rule (`audrey rules` lists it).';
const NEEDS_APPROVAL =
  "A must-follow rule asks for the user's approval of this action. Do not run it before they have agreed.";
const NEEDS_COMMAND =
  'Run what the must-follow rule requires first. Guard allows this action once that command is recorded in this project after the last file edit.';
const NEEDS_FLAG =
  'A must-follow rule allows this command only with the option it names. Add it, or ask the user to change the rule (`audrey rules` lists it).';
const REMINDER =
  'Check that this must-follow rule is satisfied; Guard cannot tell from its records.';

/** Decides what a compiled rule says about one action. */
export function applyRule(
  rule: CompiledRule,
  action: RuleAction,
  history: CommandHistory = () => [],
): RuleVerdict {
  const steps = stepsOfAction(action);
  const places = new Set(
    action.cwd ? [basename(action.cwd), basename(projectRoot(action.cwd))].flatMap(nameParts) : [],
  );
  const judge = (condition: Condition, index: number): RuleVerdict => {
    const step = steps[index]!;
    switch (condition.kind) {
      case 'none':
        return { outcome: 'blocks', advice: FORBIDDEN };
      case 'person':
        return { outcome: 'asks', advice: NEEDS_APPROVAL };
      case 'unknown':
        return { outcome: 'reminds', advice: REMINDER };
      case 'flags':
        return condition.flags.every(flag => step.flags.has(flag))
          ? { outcome: 'met' }
          : { outcome: 'blocks', advice: NEEDS_FLAG };
      case 'commands': {
        // An edit makes an earlier test run stale, but not for the next edit:
        // a rule about editing would never be satisfied twice.
        const edits = step.operations.some(
          ({ parts }) => parts.length === 1 && parts[0] === EDIT_STEMS[0],
        );
        return prerequisitesMet(condition.needs, steps.slice(0, index), () => history(!edits))
          ? { outcome: 'met' }
          : { outcome: 'blocks', advice: NEEDS_COMMAND };
      }
    }
  };
  let verdict: RuleVerdict = { outcome: 'unrelated' };
  for (const { targets, condition } of rule.constraints) {
    for (const index of steps.keys()) {
      if (!targets.some(target => matchesStep(target, steps, index, places))) continue;
      const judged = judge(condition, index);
      if (OUTCOMES.indexOf(judged.outcome) > OUTCOMES.indexOf(verdict.outcome)) verdict = judged;
    }
  }
  return verdict;
}
