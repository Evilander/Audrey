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
import {
  absolutePath,
  bestMatch,
  bothMatch,
  couldBe,
  eitherMatch,
  fitsFilter,
  KIND_OF_FILE,
  liesBelow,
  look,
  mayName,
  namedFile,
  NOWHERE,
  pathMatches,
  samePlace,
  UNKNOWN,
  type Match,
  type PathContext,
} from './action-path.js';
import {
  AMBIGUOUS_PROGRAMS,
  EDIT_STEMS,
  EDIT_VERBS,
  flagNames,
  isReadOnlyShellAction,
  joinCompounds,
  mayBeOmitted,
  MODIFIERS,
  nameParts,
  OPERAND_PROGRAMS,
  OPERATION_WORDS,
  programName,
  PROGRAMS,
  READ_STEMS,
  READING_TOOLS,
  readingsOfAction,
  stem,
  stems,
  TARGET_RUNNERS,
  TWO_LEVEL,
  words,
  writtenSteps,
  type OperationName,
  type RuleAction,
  type Step,
} from './command-steps.js';
import { quotedStrings } from './inline-code.js';
import { checkoutRoot, projectRoot } from './project.js';

export {
  commandOperations,
  editedProjects,
  isReadOnlyShellAction,
  type RuleAction,
} from './command-steps.js';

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

/** What a rule says about an action, weakest first. */
export type RuleOutcome = 'unrelated' | 'met' | 'reminds' | 'asks' | 'blocks';

export interface RuleVerdict {
  outcome: RuleOutcome;
  advice?: string;
  /** The action could not be read far enough to tell whether the rule is about it. */
  unread?: boolean;
}

/**
 * Commands recorded in this project as commandOperations wrote them, either
 * all of the recent ones or those since a file was last edited.
 */
export type CommandHistory = (sinceLastEdit: boolean) => string[][];

const OUTCOMES: RuleOutcome[] = ['unrelated', 'met', 'reminds', 'asks', 'blocks'];
const MAX_RULE_CHARS = 2000;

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

// Activities a condition can name without spelling out the command.
const ACTIVITIES = words('test lint typecheck format build');
const NEGLECT = /^(?:always )?(?:skip|omit|ignore|bypass|don't (?:bother|need)|no need)\b/i;

const SOFT = stems(SOFT_WORDS);
const REHEARSAL = stems(REHEARSAL_WORDS);
const ACTIVITY_STEMS = stems(ACTIVITIES);
const DELETE_STEM = stem('delete');
// Said of a file, these mean its content. "Never show a banner" is about no file.
const SHOWING = stems(['show', 'print', 'display', 'dump', 'expose']);

function isPathLike(token: string): boolean {
  return (
    /[\\/*]/.test(token) ||
    /^(?:\.{1,2}|~|\.[a-z].*)$/i.test(token) ||
    /\w\.[a-z][a-z0-9]{0,7}$/i.test(token)
  );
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
  const steps = writtenSteps(command).filter(step => step.program !== undefined);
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
const FILE_VERBS = new Set([...EDIT_STEMS, ...READ_STEMS, DELETE_STEM]);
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
      const full = parseTarget(`${verb}${piece}${shared} ${context}`, commands);
      // "read or print .env" names the file once, for both.
      if (bare && full.paths.length === 0 && FILE_VERBS.has(target.words[0]?.stem ?? '')) {
        const later = pieces.slice(index + 1).map(other => parseTarget(other, commands).paths);
        full.paths.push(...(later.find(paths => paths.length > 0) ?? []));
      }
      return full;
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

/** What holds for the whole action a rule is compared with. */
interface ActionContext {
  /** Names of the folder and the project it runs in. */
  places: Set<string>;
  root: string;
  /** Nothing it does can change anything. */
  looksOnly: boolean;
}

const pathContext = (step: Step, { root }: ActionContext): PathContext => ({
  directories: step.directories ?? [NOWHERE],
  root,
  ...(step.except ? { except: step.except } : {}),
});

// Words of a rule that a command says with an option and not with a name.
const OPTION_WORDS = stems(['force', 'hard', 'amend', 'squash', 'interactive', 'recursive']);

/** Every part of an argument has to be in the rule: `main`, not `fix-main-menu`. */
function argumentCovers(step: Step, word: string, targetStems: Set<string>): Match {
  const isPush = step.program === 'git' && step.operands[0] === 'push';
  const pieces = [...step.paths, step.branch ?? ''].flatMap(path => {
    if (path === '') return [];
    const given = path.replace(/^\+/, '');
    // The branch `fix/main` is not main, while `refs/heads/main` is.
    return isPush
      ? given.split(/[:=@]+/).map(ref => ref.replace(/^(?:refs\/+)?(?:heads|for)\/+/, ''))
      : given.split(/[\\/:=@]+/);
  });
  return bestMatch(pieces, piece => {
    const parts = nameParts(piece.replaceAll(UNKNOWN, ' '));
    if (parts.includes(word) && parts.every(p => targetStems.has(p) || SOFT.has(p))) return 'yes';
    // `$BRANCH` may be main, `fix-$NAME` is not.
    const isOpen = piece.includes(UNKNOWN) && !OPTION_WORDS.has(word);
    return isOpen && parts.every(p => targetStems.has(p)) ? 'maybe' : 'no';
  });
}

/** Whether a command has a flag, or a word that may turn out to be it. */
function hasFlag(step: Step, flag: string): Match {
  if (step.flags.has(flag)) return 'yes';
  // Git takes a long option cut short, as in `--no-verif`.
  const shortened = (name: string): boolean =>
    name.length > 1 && flag.startsWith(name) && flag[name.length] !== '-';
  if (step.program === 'git' && [...step.flags].some(shortened)) return 'yes';
  const short = flag === 'recursive' ? 'r' : flag[0]!;
  const spellings = flag.startsWith('-') ? [flag] : [`--${flag}`, `-${short}`];
  const open = step.loose?.some(word => spellings.some(spelling => couldBe(word, spelling)));
  // A long word behind one dash is an option with its value, or a row of options.
  const inRow =
    (flag.length === 1 || flag === 'force' || flag === 'recursive') &&
    [...step.flags].some(
      name => /^-[a-z0-9]{5,}$/.test(name) && name.includes(short.toLowerCase()),
    );
  return open || inRow ? 'maybe' : 'no';
}

/** Whether a word that only the shell can fill in may be the option a rule's word stands for. */
function mayBeOption(step: Step, word: string): boolean {
  const spellings = [`--${word}*`, ...(word === stem('force') ? ['-f'] : [])];
  return (step.loose ?? []).some(
    arg =>
      (arg.startsWith('-') || OPTION_WORDS.has(word)) &&
      spellings.some(spelling => couldBe(arg, spelling)),
  );
}

/** Whether an operand of a command is the one a rule spells out. */
function sameOperand(wanted: string, operand: string, step: Step, at: PathContext): Match {
  if (wanted.toLowerCase() === operand.toLowerCase()) return 'yes';
  const takesFiles = OPERAND_PROGRAMS.has(step.program!);
  let match: Match = 'no';
  if (isPathLike(wanted)) match = pathMatches(wanted, operand, at);
  else if (takesFiles) match = samePlace(wanted, operand, at);
  if (step.removes) match = eitherMatch(match, liesBelow(wanted, operand, at));
  if (match === 'no' && operand.includes(UNKNOWN) && couldBe(operand, wanted)) return 'maybe';
  return match;
}

function sameCommand(wanted: Step, step: Step, context: ActionContext): Match {
  if (wanted.program !== step.program) return 'no';
  // What a record left out cannot count against it: Guard would wait for a
  // command it has already seen.
  const omitted = step.partial === true;
  let match: Match = 'yes';
  for (const flag of wanted.flags) {
    if (!mayBeOmitted(step, flag)) match = bothMatch(match, hasFlag(step, flag));
  }
  const [first, ...rest] = wanted.operands;
  if (first === undefined || match === 'no') return match;
  if (step.operands.length === 0) return omitted ? match : 'no';
  const at = pathContext(step, context);
  const named = TARGET_RUNNERS.has(step.program!) ? step.operands : step.operands.slice(0, 1);
  match = bothMatch(
    match,
    bestMatch(OPERAND_PROGRAMS.has(step.program!) ? step.operands : named, operand =>
      stem(first) === stem(operand) ? 'yes' : sameOperand(first, operand, step, at),
    ),
  );
  if (omitted) return match;
  for (const operand of rest) {
    const same = bestMatch(step.operands, given => sameOperand(operand, given, step, at));
    match = bothMatch(match, same);
  }
  return match;
}

/** `--prod` says production; every `--force...` spelling is a force. */
function namesFlag(flag: string, word: string): boolean {
  return stem(flag) === word || (word === stem('force') && flag.startsWith('force'));
}

/** Whether the parts of a command a rule spells out ran in order, the last at `index`. */
function matchesCommands(
  parts: Step[],
  steps: Step[],
  index: number,
  context: ActionContext,
): Match {
  const last = parts.at(-1);
  if (last === undefined) return 'yes';
  let match = sameCommand(last, steps[index]!, context);
  let at = index;
  for (const part of parts.slice(0, -1).reverse()) {
    let found: Match = 'no';
    while (match !== 'no' && found === 'no' && at > 0) {
      at -= 1;
      found = sameCommand(part, steps[at]!, context);
    }
    match = bothMatch(match, found);
  }
  return match;
}

/** Whether a step works on every path a rule names. */
function matchesPaths(paths: string[], step: Step, context: ActionContext): Match {
  const at = pathContext(step, context);
  let match: Match = step.reads ?? step.writes ?? 'yes';
  for (const path of paths) {
    let found = bestMatch(step.paths, candidate => {
      const named = pathMatches(path, candidate, at);
      return step.removes ? eitherMatch(named, liesBelow(path, candidate, at)) : named;
    });
    if (found !== 'yes' && step.trees) found = eitherMatch(found, searches(path, step.trees, at));
    match = bothMatch(match, found);
    if (match === 'no') return match;
  }
  return match;
}

/** Whether a search through whole folders comes across a file that is there. */
function searches(path: string, trees: NonNullable<Step['trees']>, at: PathContext): Match {
  const { folders, only, except } = trees;
  const isSearched = (file: string): boolean =>
    (only.length === 0 || only.some(filter => fitsFilter(filter, file))) &&
    !except.some(filter => fitsFilter(filter, file));
  const holdsSearched = (place: string): Match =>
    look(place, (file, isFolder) => !isFolder && isSearched(file));
  const place = namedFile(path, at);
  if (place !== undefined) {
    const inside = bestMatch(folders, folder => liesBelow(path, folder, at));
    const match = inside === 'no' ? inside : bothMatch(inside, holdsSearched(place));
    if (match !== 'no') return match;
  }
  const isNamed = (file: string): boolean =>
    mayName(path, basename(file)) &&
    pathMatches(path, file, at) === 'yes' &&
    holdsSearched(file) !== 'no';
  const starts = folders.flatMap(folder =>
    at.directories.map(directory => absolutePath(folder, directory)),
  );
  return starts.some(start => look(start, isNamed) === 'yes') ? 'yes' : 'no';
}

const ACCESS = stem('access');
const isLook = (word: string): boolean => READ_STEMS.has(word) || word === ACCESS;

/** Whether the rule can mean an action that only looks: it says so, or spells it out. */
function meansLooking({ commands, words: named }: Target): boolean {
  return commands.length > 0 || named.length === 0 || named.some(word => isLook(word.stem));
}

/** Whether code that starts no program may still do to a file what the rule is about. */
function matchesCode(target: Target, step: Step, context: ActionContext): Match {
  const { code, codeFiles } = step;
  if (code === undefined || codeFiles === undefined) return 'no';
  if (target.commands.length > 0 || target.flags.length > 0) return 'no';
  const verbs = target.words.filter(({ stem: word }) => FILE_VERBS.has(word) || word === ACCESS);
  const looks = verbs.some(({ stem: word }) => isLook(word));
  const deletes = verbs.some(({ stem: word }) => word === DELETE_STEM);
  const edits = verbs.some(({ stem: word }) => word !== DELETE_STEM && !READ_STEMS.has(word));
  const { read, changed, removed } = codeFiles;
  const paths = [
    // It may hand the name on to something else that opens the file.
    ...(looks ? [...read, ...quotedStrings(code)] : []),
    ...(edits ? [...changed, ...removed] : []),
    ...(deletes ? removed : []),
  ];
  if (paths.length === 0) return 'no';
  const worksOn = { ...step, paths: [...new Set(paths)], ...(deletes ? { removes: true } : {}) };
  const targetStems = new Set(target.words.map(word => word.stem));
  let match: Match = 'maybe';
  if (target.paths.length > 0) match = matchesPaths(target.paths, worksOn, context);
  const nouns = target.words.filter(word => !verbs.includes(word) && !SOFT.has(word.stem));
  if (nouns.length === 0 && target.paths.length === 0 && !edits && !deletes) return 'no';
  for (const { stem: word } of nouns) {
    match = bothMatch(match, argumentCovers(worksOn, word, targetStems));
  }
  return bothMatch(match, 'maybe');
}

/** Whether what a step shows of itself is what a rule is about. */
function matchesShown(target: Target, steps: Step[], index: number, context: ActionContext): Match {
  const step = steps[index]!;
  const targetStems = new Set(target.words.map(word => word.stem));
  if (context.looksOnly && !meansLooking(target)) return 'no';
  if (step.looks !== undefined && !targetStems.has(step.looks)) return 'no';
  // `npm test > run.log` writes a file, but only a rule about that file means it.
  if (step.incidental && target.paths.length === 0) {
    const specific = target.words.some(({ stem: word }) => {
      return !SOFT.has(word) && !step.operations.some(({ parts }) => parts.includes(word));
    });
    const shows = step.reads && target.words.some(word => SHOWING.has(word.stem));
    if (!specific || shows) return 'no';
  }
  const wantedFlags = [...target.flags, ...target.commands.flatMap(part => [...part.flags])];
  const rehearses =
    step.rehearses && !wantedFlags.some(flag => step.flags.has(flag) && flag !== 'force');
  // A word that is not known yet may take the option back.
  if (rehearses && !step.loose) return 'no';
  let match = matchesCommands(target.commands, steps, index, context);
  if (rehearses) match = bothMatch(match, 'maybe');
  for (const flag of target.flags) match = bothMatch(match, hasFlag(step, flag));
  if (match !== 'no' && target.paths.length > 0) {
    match = bothMatch(match, matchesPaths(target.paths, step, context));
  }
  if (match === 'no') return match;
  // `gh release view` is not a release; `make test release` runs one.
  const looksOn =
    !step.prose &&
    !step.reads &&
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
    if (OPTION_WORDS.has(word.stem) && hasFlag(step, word.stem) === 'yes') continue;
    if (step.implied.has(word.stem)) continue;
    if (!word.destination && context.places.has(word.stem)) continue;
    let covers = argumentCovers(step, word.stem, targetStems);
    if (covers === 'no' && mayBeOption(step, word.stem)) covers = 'maybe';
    match = bothMatch(match, covers);
    if (match === 'no') return match;
  }
  if (operationNamed) return match;
  return step.openName ? 'maybe' : 'no';
}

/** Whether a step is what a rule is about: "maybe" where it could not be read. */
function matchesStep(target: Target, steps: Step[], index: number, context: ActionContext): Match {
  const step = steps[index]!;
  if (step.hinted) return bothMatch(matchesShown(target, steps, index, context), 'maybe');
  const shown =
    step.program === undefined && step.unread !== undefined
      ? 'no'
      : matchesShown(target, steps, index, context);
  // Its name may hold what the rule is about, or a verb nobody has listed.
  const mayLook =
    step.mayLook !== undefined && !target.words.some(word => word.stem === step.mayLook);
  if (mayLook) return bothMatch(shown, 'maybe');
  if (shown === 'yes') return shown;
  if (step.unread !== undefined) return 'maybe';
  return eitherMatch(shown, matchesCode(target, step, context));
}

const NO_CONTEXT: ActionContext = { places: new Set(), root: NOWHERE, looksOnly: false };

// `test -f x` runs no tests, and `: npm test` runs nothing.
const DOES_NOTHING = words('test [ [[ : true false echo printf');

/** Whether a step was run and did more than tell about itself, unless that is what is needed. */
function isDone(need: Target, { program = '', skipped, hinted, flags }: Step): boolean {
  if (skipped || hinted || DOES_NOTHING.has(program)) return false;
  return ['version', 'help'].every(
    flag => !flags.has(flag) || need.commands.some(command => command.flags.has(flag)),
  );
}

/** Whether a prerequisite is certain to be among the steps. */
function includes(need: Target, steps: Step[]): boolean {
  return steps.some(
    (step, index) => isDone(need, step) && matchesStep(need, steps, index, NO_CONTEXT) === 'yes',
  );
}

/** Whether every prerequisite ran earlier in this action or in one recorded before it. */
function prerequisitesMet(needs: Target[], earlier: Step[], recorded: () => string[][]): boolean {
  let pending = needs.filter(need => !includes(need, earlier));
  if (pending.length === 0) return true;
  for (const commands of recorded()) {
    const steps = commands.flatMap(writtenSteps);
    pending = pending.filter(need => !includes(need, steps));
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
const UNREADABLE =
  'Guard could not read what this command runs, so it cannot tell whether the must-follow rule forbids it. Write the command out in full, without eval, variables or code built at run time, or ask the user.';

const SEARCHES =
  "This search goes through a file a must-follow rule keeps closed. Name the folders to search, or leave the file out: --exclude=<name> for grep, -g '!<name>' for rg.";

interface ReadAction {
  readings: Step[][];
  context: ActionContext;
  /** When to stop comparing, on the clock of `performance.now`. */
  until: number;
}

// A hook that runs out of time lets the call through, so past this one the
// answer is that the action could not be read.
const MAX_MATCHING_MS = 6000;

/**
 * What is left of a rule when something it names is gone: a command that no
 * longer exists cannot be asked for first, but what was forbidden still is.
 */
export function withoutPrerequisites(rule: CompiledRule): CompiledRule {
  return { constraints: rule.constraints.filter(({ condition }) => condition.kind !== 'commands') };
}

// Every rule in force is applied to the same action.
const readActions = new WeakMap<RuleAction, ReadAction>();

function readAction(action: RuleAction): ReadAction {
  const known = readActions.get(action);
  if (known) return known;
  const { cwd } = action;
  const read: ReadAction = {
    readings: readingsOfAction(action),
    context: {
      places: new Set(cwd ? [basename(cwd), basename(projectRoot(cwd))].flatMap(nameParts) : []),
      root: cwd ? absolutePath(checkoutRoot(cwd)) : NOWHERE,
      looksOnly:
        READING_TOOLS.has(action.tool?.toLowerCase() ?? '') || isReadOnlyShellAction(action),
    },
    until: performance.now() + MAX_MATCHING_MS,
  };
  readActions.set(action, read);
  return read;
}

/** What a verdict comes to when only part of the action could be read. */
function inDoubt(verdict: RuleVerdict): RuleVerdict {
  if (verdict.outcome === 'met') return verdict;
  if (verdict.outcome === 'reminds') return { outcome: 'unrelated' };
  return { outcome: 'asks', advice: UNREADABLE, unread: true };
}

function outranks(next: RuleVerdict, current: RuleVerdict): boolean {
  const [a, b] = [OUTCOMES.indexOf(next.outcome), OUTCOMES.indexOf(current.outcome)];
  return a > b || (a === b && !next.unread && current.unread === true);
}

/** Decides what a compiled rule says about one action. */
export function applyRule(
  rule: CompiledRule,
  action: RuleAction,
  history: CommandHistory = () => [],
): RuleVerdict {
  if (rule.constraints.length === 0) return { outcome: 'unrelated' };
  const { readings, context, until } = readAction(action);
  const judge = (condition: Condition, steps: Step[], index: number): RuleVerdict => {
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
  for (const steps of readings) {
    for (const { targets, condition } of rule.constraints) {
      for (const index of steps.keys()) {
        const isLate = performance.now() > until;
        const match = isLate
          ? 'maybe'
          : bestMatch(targets, target => matchesStep(target, steps, index, context));
        if (match === 'no') continue;
        const known = judge(condition, steps, index);
        const { trees, ...step } = steps[index]!;
        if (known.advice === FORBIDDEN && trees && match === 'yes') {
          const named = targets.some(target => matchesStep(target, [step], 0, context) === 'yes');
          if (!named) known.advice = SEARCHES;
        }
        const judged = match === 'yes' ? known : inDoubt(known);
        if (outranks(judged, verdict)) verdict = judged;
      }
    }
  }
  return verdict;
}
