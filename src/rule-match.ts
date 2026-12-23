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

import { basename } from 'node:path';
import { projectRoot } from './project.js';
import { redact } from './redact.js';
import { profileShellCommand, shellCommandSegments, type ShellWord } from './shell-command.js';

export interface RuleAction {
  tool?: string;
  /** A shell command, or a description from a caller that has no command. */
  action: string;
  command?: string;
  /** Verb signatures of the full command; see AgentAction.signatures. */
  signatures?: string[];
  files?: string[];
  cwd?: string;
}

/** What a rule says about something: a command, a file, or an operation in words. */
interface Target {
  command?: Step;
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
  | { kind: 'unknown' };

interface Constraint {
  targets: Target[];
  condition: Condition;
  /** Whether an unknown condition still stops the action, or only reminds. */
  strict: boolean;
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
  flags: Set<string>;
  paths: string[];
  /** Words that hold for the whole step, such as "file" for an edit. */
  implied: Set<string>;
  /** A description, whose every word may name the operation. */
  prose: boolean;
}

export type RuleOutcome = 'unrelated' | 'met' | 'reminds' | 'blocks';

export interface RuleVerdict {
  outcome: RuleOutcome;
  advice?: string;
}

/** Commands recorded in this project, newest first, as commandOperations wrote them. */
export type CommandHistory = () => string[][];

const MAX_RULE_CHARS = 2000;
const MAX_OPERATIONS = 12;
const MAX_OPERATION_CHARS = 160;

const words = (value: string): Set<string> => new Set(value.split(' '));

const EDIT_TOOLS = words('edit multiedit write notebookedit apply_patch');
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
const WRAPPERS = words('sudo doas env time nice nohup command builtin exec xargs caffeinate');
const PACKAGE_MANAGERS = words('npm pnpm yarn bun');
const INTERPRETERS = words('node bun deno python python3 ruby perl php bash sh zsh tsx ts-node');
const TARGET_RUNNERS = words('make just task rake gradle gradlew nx turbo');
const TWO_LEVEL = words('gh aws gcloud az docker-compose');
// Their operands are data, so a name found there is not what they do.
const OPERAND_PROGRAMS = words(
  'rm rmdir unlink trash mkdir touch cp mv ln chmod chown cat ls echo printf grep rg sed awk ' +
    'head tail find test open code vim nano tar zip unzip kill pkill killall curl wget ssh scp ' +
    'rsync cd export tee truncate sort jq diff',
);

const DELETE_PROGRAMS = words('rm rmdir unlink trash');
const EDIT_VERBS = 'edit modify change touch write overwrite update alter rewrite patch'.split(' ');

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

const PERSON =
  /\b(?:ask(?:s|ed|ing)?|approv\w*|confirm\w*|permission|consent|sign-?off|go-ahead|say so|tell(?:s|ing)? you|check(?:ing)? with (?:me|us)|told|review(?:ed)? by)\b/i;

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
  mocha: 'test',
  tsc: 'typecheck',
  mypy: 'typecheck',
  pyright: 'typecheck',
};
// Activities a condition can name without spelling out the command.
const ACTIVITIES = words('test lint typecheck format build');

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
  return /[\\/*]/.test(token) || /^\.[a-z]/i.test(token) || /\w\.[a-z][a-z0-9]{0,7}$/i.test(token);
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
    if (!head.quoted && /^[A-Za-z_]\w*=/.test(head.text)) {
      rest = rest.slice(1);
      continue;
    }
    const program = programName(head.text);
    if (program === 'timeout') {
      rest = rest.slice(2);
      continue;
    }
    if (WRAPPERS.has(program)) {
      steps.push(commandStep(program, []));
      rest = rest.slice(1);
      while (rest[0]?.text.startsWith('-')) rest = rest.slice(1);
      continue;
    }
    const inner = wrappedCommand(program, rest.slice(1));
    if (inner) {
      steps.push(commandStep(program, []));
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
  let rest = args;
  const sub = args[0]?.text;
  if (program === 'npx' || program === 'bunx' || program === 'pnpx' || program === 'uvx') {
    while (rest[0]?.text.startsWith('-')) rest = rest.slice(1);
  } else if (
    (PACKAGE_MANAGERS.has(program) && /^(?:exec|dlx|x)$/.test(sub ?? '')) ||
    (/^(?:uv|poetry|pipenv)$/.test(program) && sub === 'run') ||
    (program === 'bundle' && sub === 'exec')
  ) {
    rest = args.slice(args[1]?.text === '--' ? 2 : 1);
  } else if (/^python3?$/.test(program) && sub === '-m') {
    rest = args.slice(1);
  } else {
    return undefined;
  }
  const target = rest[0];
  if (!target) return undefined;
  const at = target.text.lastIndexOf('@');
  return [{ ...target, text: at > 0 ? target.text.slice(0, at) : target.text }, ...rest.slice(1)];
}

/** How many operands name the operation: `gh pr create` has two, `git push` one. */
function operationDepth({ program, operands }: Pick<Step, 'program' | 'operands'>): number {
  const nested = TWO_LEVEL.has(program ?? '') || /^(?:compose|stack)$/.test(operands[0] ?? '');
  return nested ? 2 : 1;
}

function commandStep(program: string, args: ShellWord[]): Step {
  const flags = new Set<string>();
  const values: string[] = [];
  let operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const { text } = args[i]!;
    // Git's own options come before the subcommand and take a value.
    if (program === 'git' && operands.length === 0 && (text === '-C' || text === '-c')) i++;
    else if (text !== '-' && text.startsWith('-')) {
      if (/^--dry-run=(?:false|none)$/.test(text)) continue;
      for (const name of flagNames(text)) flags.add(name);
      if (MESSAGE_FLAGS.has(text)) i++;
      else if (text.includes('=') && !/\s/.test(text))
        values.push(text.split('=').slice(1).join('='));
    } else if (!/\s/.test(text)) operands.push(text);
  }
  if (PACKAGE_MANAGERS.has(program)) operands = packageManagerOperands(operands);
  if (program === 'git' && operands[0] === 'push' && operands.some(arg => arg.startsWith('+'))) {
    flags.add('force');
  }

  const names: string[] = [];
  if (INTERPRETERS.has(program) && operands[0]) names.push(basename(operands[0]));
  else if (TARGET_RUNNERS.has(program)) names.push(...operands);
  else if (!OPERAND_PROGRAMS.has(program)) {
    const depth = operationDepth({ program, operands });
    names.push(...operands.slice(0, depth).filter(operand => /^[a-z][\w:.-]*$/i.test(operand)));
  }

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
  if (
    program === 'tee' ||
    program === 'truncate' ||
    ((program === 'sed' || program === 'perl') && [...flags].some(name => /^-?i/.test(name)))
  ) {
    for (const verb of EDIT_STEMS) operations.push({ parts: [verb] });
    for (const word of FILE_STEMS) implied.add(word);
  }
  if (operands.some(operand => /^(?:un)?install$|^up(?:date|grade)$/.test(operand))) {
    for (const word of PACKAGE_STEMS) implied.add(word);
  }
  const paths = [...operands, ...values];
  return { program, operations, operands, flags, paths, implied, prose: false };
}

/** `npm run test`, `npm t` and `npm test` are one operation; so are `add` and `install`. */
function packageManagerOperands(operands: string[]): string[] {
  const [first, ...rest] = operands;
  if (first === undefined) return operands;
  if (/^(?:run|run-script|rum|urn)$/.test(first)) return rest;
  if (/^(?:t|tst)$/.test(first)) return ['test', ...rest];
  if (/^(?:i|in|add)$/.test(first)) return ['install', ...rest];
  if (/^(?:un|uninstall|rm|r|remove)$/.test(first)) return ['uninstall', 'delete', ...rest];
  return operands;
}

function stepsOfCommand(command: string): Step[] {
  return shellCommandSegments(command).flatMap(segment => commandSteps(segment.words));
}

function proseStep(text: string): Step {
  const clause = text.split(
    /\b(?:before|after|without|with|because|so that|until|unless)\b|[,;]/i,
  )[0]!;
  const operands = clause.split(/\s+/).filter(Boolean);
  return {
    operations: operands.map(operand => ({ parts: nameParts(operand) })),
    operands,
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
    flags: new Set(),
    paths: files,
    implied: new Set(FILE_STEMS),
    prose: false,
  };
}

// Autopilot hands over "input_chars=N command=..." with the newlines of a
// script collapsed. A later line's command then sits among the first line's
// arguments, and a heredoc's body reads as commands. The signatures were taken
// from the full text, so they decide which of these programs really run.
const AUTOPILOT_COMMAND = /^input_chars=\d+ command=/;

function flattenedSteps(command: string, signatures: string[]): Step[] {
  const known = new Set(signatures);
  const programs = new Set(signatures.map(signature => signature.split(' ')[0]));
  const runs = (words: ShellWord[]) =>
    profileShellCommand(words.map(word => word.text).join(' ')).signatures.some(s => known.has(s));
  return shellCommandSegments(command).flatMap(({ signature, words: segment }) => {
    const starts = signature !== undefined && known.has(signature) ? [0] : [];
    for (let i = 1; i < segment.length; i++) {
      const word = segment[i]!;
      if (word.quoted || !programs.has(programName(word.text))) continue;
      if (runs(segment.slice(i))) starts.push(i);
    }
    return starts.flatMap((start, index) => commandSteps(segment.slice(start, starts[index + 1])));
  });
}

function stepsOfAction(action: RuleAction): Step[] {
  const tool = action.tool?.toLowerCase() ?? '';
  const files = action.files ?? [];
  const text = action.command ?? action.action;
  if (EDIT_TOOLS.has(tool)) {
    const patched = [...text.matchAll(/\*\*\* (?:Add|Update|Delete) File: (\S+)/g)];
    return [editStep([...files, ...patched.map(match => match[1]!)], tool)];
  }
  if (tool.startsWith('mcp__')) {
    const names = tool.split('__').slice(1).map(nameParts);
    const operations = names.flat().map(part => ({ parts: [part] }));
    const step = { ...proseStep(''), operations, paths: files };
    const writes = names.at(-1)?.some(part => EDIT_STEMS.includes(part)) && files.length > 0;
    return writes ? [step, editStep(files, 'write')] : [step];
  }

  const command = text.replace(AUTOPILOT_COMMAND, '');
  if (command !== text) {
    return flattenedSteps(command, action.signatures ?? profileShellCommand(command).signatures);
  }
  const steps = stepsOfCommand(command);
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
 * The commands of a shell action, reduced to program, operation and flag names
 * so a later check can tell whether a rule's prerequisite has been run. No
 * other argument is kept.
 */
export function commandOperations(action: RuleAction): string[] {
  const tool = action.tool?.toLowerCase() ?? '';
  if (EDIT_TOOLS.has(tool) || tool.startsWith('mcp__')) return [];
  const operations = stepsOfAction(action).flatMap(step => {
    if (step.program === undefined || WRAPPERS.has(step.program)) return [];
    const depth = OPERAND_PROGRAMS.has(step.program) ? 0 : operationDepth(step);
    const shape = INTERPRETERS.has(step.program) ? /^[\w.@][\w:./@-]*$/ : /^[a-z][\w:.-]*$/i;
    const names = step.operands.slice(0, depth).filter(operand => shape.test(operand));
    const flags = [...step.flags].filter(name => /^\w[\w-]+$/.test(name)).map(name => `--${name}`);
    return [
      redact([step.program, ...names, ...flags].join(' ')).text.slice(0, MAX_OPERATION_CHARS),
    ];
  });
  return [...new Set(operations)].slice(0, MAX_OPERATIONS);
}

/** Whether the shell classifier recognises the whole action as read-only. */
export function isReadOnlyShellAction(action: RuleAction): boolean {
  if (!SHELL_TOOLS.has(action.tool?.toLowerCase() ?? '')) return false;
  const text = action.command ?? action.action;
  return !AUTOPILOT_COMMAND.test(text) && profileShellCommand(text).readOnly;
}

const COMMAND_MARK = /^⟦(\d+)⟧$/;
const PHRASE_BREAK = words(
  'before without in on unless until because since first after when and or nor then to if for ' +
    'while from with instead rather not never as at by is are must should will has have passes ' +
    'pass succeeds again directly under over into against during every each always the this ' +
    'that your my our a an any it',
);

/** Takes the commands a rule spells out, leaving a mark where each one stood. */
function extractCommands(text: string): { text: string; commands: Step[] } {
  const commands: Step[] = [];
  const mark = (command: string): string | undefined => {
    const step = stepsOfCommand(command).at(-1);
    if (!step) return undefined;
    commands.push(step);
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
    const isProgram =
      PROGRAMS.has(bare) ||
      (AMBIGUOUS_PROGRAMS.has(bare) && /^(?:run|running|execute|executing)$/i.test(previous));
    if (!isProgram) {
      out.push(token);
      continue;
    }
    const command = [bare];
    let end = i;
    let ended = token !== bare && /[)"',;:.!?]$/.test(token);
    while (!ended && end + 2 < tokens.length) {
      const next = tokens[end + 2]!;
      const word = next.replace(/[)"',;:.!?]+$/, '');
      const operands = command.slice(1).filter(part => !part.startsWith('-')).length;
      const accepted =
        word.startsWith('-') ||
        /[:/@=]|\w\.\w/.test(word) ||
        operands === 0 ||
        command.at(-1) === 'run' ||
        (TWO_LEVEL.has(bare) && operands === 1);
      if (!word || PHRASE_BREAK.has(word.toLowerCase()) || !accepted || COMMAND_MARK.test(word))
        break;
      command.push(word);
      end += 2;
      ended = word !== next;
    }
    const trailing = /[)"',;:.!?]*$/.exec(tokens[end]!)?.[0] ?? '';
    out.push((mark(command.join(' ')) ?? command.join(' ')) + trailing);
    i = end;
  }
  return { text: out.join(''), commands };
}

function parseTarget(text: string, commands: Step[]): Target {
  const target: Target = { words: [], flags: [], paths: [] };
  let destination = false;
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^["'(]+|["'),;:.!?]+$/g, '');
    if (!token) continue;
    const mark = COMMAND_MARK.exec(token);
    if (mark) {
      target.command = commands[Number(mark[1])];
      continue;
    }
    if (/^--?[a-z]/i.test(token)) {
      target.flags.push(...flagNames(token));
      continue;
    }
    if (isPathLike(token)) {
      target.paths.push(token);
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
  if (hard.length > 1 || target.paths.length > 0 || target.command) target.words = hard;
  return target;
}

function isEmpty(target: Target): boolean {
  return (
    !target.command && target.flags.length === 0 && !target.words.some(word => !SOFT.has(word.stem))
  );
}

const OPERATION_VERBS = stems([
  ...EDIT_VERBS,
  ...'push commit deploy publish release delete drop destroy merge rebase reset install uninstall create add upgrade move rename kill stop restart start migrate rotate sign test build lint format tag amend squash force clean send post upload checkout switch revert'.split(
    ' ',
  ),
]);
// What follows one of these after a comma is a new instruction, not one more
// thing the rule is about.
const NEW_INSTRUCTION =
  /^(?:always|use|run|do|make|instead|but|so|only|then|it|they|we|you|i|that|this|which|as|ask|get|check|just|prefer|rather|even|especially|not)\b/i;

/** "commit, push or deploy to main" -> three targets, each keeping "to main". */
function parseTargets(text: string, commands: Step[], context = ''): Target[] {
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
        target.command !== undefined ||
        (target.words[0] !== undefined && OPERATION_VERBS.has(target.words[0].stem));
      const bare = target.words.length <= 1 && target.paths.length === 0;
      const shared = index < pieces.length - 1 && bare ? tail : '';
      const verb = index > 0 && !startsNew && head ? `${head} ` : '';
      return parseTarget(`${verb}${piece}${shared} ${context}`, commands);
    })
    .filter(target => !isEmpty(target));
}

function parseCondition(text: string, commands: Step[]): Condition {
  if (PERSON.test(text)) return { kind: 'person' };
  const needs = [...text.matchAll(/⟦(\d+)⟧/g)].map((match): Target => ({
    command: commands[Number(match[1])],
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
      .find(word => [...ACTIVITIES].some(name => stem(name) === word));
    if (!activity) return { kind: 'unknown' };
    needs.push({ words: [{ stem: activity, destination: false }], flags: [], paths: [] });
  }
  return { kind: 'commands', needs };
}

const NEGATION =
  /^(?:no|stop|avoid|refrain from)\s+|\b(?:never(?: ever)?|(?:do not|don't|dont|must not|mustn't|should not|shouldn't|may not|can ?not|can't)(?: ever)?|no longer)\b\s*/i;
const EXCEPTION =
  /^(.*?)\s*,?\s*\b(without|unless|until|before|prior to|except (?:when|if|after|with)|if|when|whenever|while|during)\b\s+(.+)$/i;
const NOT_A_CONDITION = /^(?:if|when|whenever|while|during)$/i;

function compileSentence(sentence: string, commands: Step[]): Constraint[] {
  const text = sentence
    .replace(/\s*\((?:[^)]*)\)/g, '')
    .replace(/\s*,?\s*\b(?:because|so that|otherwise|in order to|since)\b.*$/i, '')
    .replace(/\b(?:never|do not|don't|dont) (?:forget|fail|neglect) to\b/i, 'always')
    .replace(/[.!?;]+$/, '')
    .trim();
  const forbid = (targets: Target[], condition: Condition, strict = true): Constraint[] =>
    targets.length > 0 ? [{ targets, condition, strict }] : [];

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
    let condition: Condition = { kind: 'none' };
    let strict = true;
    const exception = EXCEPTION.exec(rest);
    if (exception) {
      rest = exception[1]!;
      if (NOT_A_CONDITION.test(exception[2]!)) {
        condition = { kind: 'unknown' };
        strict = false;
      } else condition = parseCondition(exception[3]!, commands);
    }
    // "Anything outside src/" is the opposite of src/, which no target says.
    if (/\b(?:outside|except|other than|apart from|besides|anything but|only)\b/i.test(rest))
      return [];
    return forbid(parseTargets(rest, commands, context), condition, strict);
  }

  const replaced =
    /\b(?:use|prefers?|run)\s+[^,]+?,?\s+(?:instead of|rather than|over|not)\s+(.+)$/i.exec(text);
  if (replaced) {
    const targets = parseTargets(replaced[1]!, commands);
    return forbid(
      targets.filter(target => target.command),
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
  if (!pair) return [];
  const condition = parseCondition(pair.need, commands);
  // "Deploys must be quick" states a wish; without a named step, an approval
  // or an order there is nothing to hold the action to.
  if (!leading && !trailing && condition.kind === 'unknown' && !/\bfirst$/i.test(text)) return [];
  return forbid(parseTargets(pair.target, commands), condition, false);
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

function pathMatches(pattern: string, path: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/^\.\//, '');
  const wanted = normalize(pattern).replace(/\/(?:\*\*?)?$/, '');
  const candidate = normalize(path);
  if (wanted.includes('*')) {
    const source = wanted
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\/?/g, '⟦')
      .replace(/\*/g, '[^/]*')
      .replace(/⟦/g, '.*');
    return new RegExp(`(?:^|/)${source}$`).test(candidate);
  }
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
  if (![...wanted.flags].every(flag => step.flags.has(flag))) return false;
  const [first, ...rest] = wanted.operands.map(operand => operand.toLowerCase());
  if (first === undefined) return true;
  const operands = step.operands.map(operand => operand.toLowerCase());
  const named = TARGET_RUNNERS.has(step.program!) ? operands : operands.slice(0, 1);
  const same = (a: string, b: string) => a === b || (isPathLike(a) && pathMatches(a, b));
  return (
    named.some(operand => same(first, operand) || stem(first) === stem(operand)) &&
    rest.every(operand => operands.some(candidate => same(operand, candidate)))
  );
}

/** `--prod` says production; every `--force...` spelling is a force. */
function namesFlag(flag: string, word: string): boolean {
  return stem(flag) === word || (word === stem('force') && flag.startsWith('force'));
}

function matchesStep(target: Target, step: Step, places: Set<string>): boolean {
  const wantedFlags = [...target.flags, ...(target.command?.flags ?? [])];
  const rehearses = step.flags.has('dry-run') || step.flags.has('help');
  if (rehearses && !wantedFlags.some(flag => flag === 'dry-run' || flag === 'help')) return false;
  if (target.command && !sameCommand(target.command, step)) return false;
  if (!target.flags.every(flag => step.flags.has(flag))) return false;
  if (!target.paths.every(path => step.paths.some(candidate => pathMatches(path, candidate)))) {
    return false;
  }
  const targetStems = new Set(target.words.map(word => word.stem));
  // `gh release view` is not a release.
  const looksOn =
    !step.prose &&
    step.operations.some(
      ({ parts }) => parts.length === 1 && REHEARSAL.has(parts[0]!) && !targetStems.has(parts[0]!),
    );
  let operationNamed = target.command !== undefined || target.words.length === 0;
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

function anyMatch(targets: Target[], steps: Step[], places = new Set<string>()): boolean {
  return steps.some(step => targets.some(target => matchesStep(target, step, places)));
}

/** Whether every prerequisite ran earlier in this action or since the target last ran. */
function prerequisitesMet(
  needs: Target[],
  targets: Target[],
  earlier: Step[],
  history: CommandHistory,
): boolean {
  const pending = new Set(needs.filter(need => !anyMatch([need], earlier)));
  if (pending.size === 0) return true;
  for (const commands of history()) {
    const steps = commands.flatMap(stepsOfCommand);
    if (anyMatch(targets, steps)) return false;
    for (const need of pending) if (anyMatch([need], steps)) pending.delete(need);
    if (pending.size === 0) return true;
  }
  return false;
}

const FORBIDDEN =
  'A must-follow rule forbids this action. Take another route, or ask the user to change the rule.';
const NEEDS_APPROVAL =
  "A must-follow rule needs the user's approval, which Guard cannot see. Ask the user to run this, or to change the rule.";
const NEEDS_COMMAND =
  'Run what the must-follow rule requires first. Guard allows this action once that command is recorded as run in this project.';
const CANNOT_CHECK =
  'Guard cannot check the condition in this must-follow rule. Ask the user to run this, or to change the rule.';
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
  let verdict: RuleVerdict = { outcome: 'unrelated' };
  for (const { targets, condition, strict } of rule.constraints) {
    for (const [index, step] of steps.entries()) {
      if (!anyMatch(targets, [step], places)) continue;
      if (condition.kind === 'none') return { outcome: 'blocks', advice: FORBIDDEN };
      if (condition.kind === 'person') return { outcome: 'blocks', advice: NEEDS_APPROVAL };
      if (condition.kind === 'commands') {
        if (!prerequisitesMet(condition.needs, targets, steps.slice(0, index), history)) {
          return { outcome: 'blocks', advice: NEEDS_COMMAND };
        }
      } else if (
        condition.kind === 'unknown' ||
        !condition.flags.every(flag => step.flags.has(flag))
      ) {
        if (strict) return { outcome: 'blocks', advice: CANNOT_CHECK };
        verdict = { outcome: 'reminds', advice: REMINDER };
        continue;
      }
      if (verdict.outcome === 'unrelated') verdict = { outcome: 'met' };
    }
  }
  return verdict;
}

/** Whether a remembered warning names the operation an action performs. */
export function namesAction(content: string, action: RuleAction): boolean {
  const mentioned = new Set(
    content
      .split(/[^\w-]+/)
      .filter(word => word && !FILLER.has(word.toLowerCase()))
      .map(stem),
  );
  return stepsOfAction(action).some(step => {
    // `npm test` is not `npm install`: the program alone names nothing.
    const named =
      step.prose || step.operations.length === 1 ? step.operations : step.operations.slice(1);
    return named.some(({ parts }) => parts.some(part => mentioned.has(part)));
  });
}
