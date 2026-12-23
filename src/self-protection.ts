/**
 * What an agent may not do to Audrey itself.
 *
 * A rule only holds if the agent it holds cannot lift it. Confirming and
 * removing rules, speaking to the prompt hook as if the user had typed, and
 * writing to the store are therefore denied to every action the hooks see. The
 * user's own terminal is not among them. This reads the same steps the rules
 * are matched against, so a wrapper, a variable or another path to the command
 * line does not get around it; what a program does once it runs is out of
 * sight here, as it is for the rules.
 */

import { existsSync, realpathSync } from 'node:fs';
import { MCP_ENTRYPOINT } from '../mcp-server/config.js';
import {
  absolutePath,
  couldBe,
  NOWHERE,
  reachesInto,
  readSmallFile,
  UNKNOWN,
} from './action-path.js';
import {
  INTERPRETERS,
  OPERAND_PROGRAMS,
  readingsOfAction,
  SHELLS,
  stepsOfCommand,
  words,
  type RuleAction,
  type Step,
} from './command-steps.js';
import { mayChangeFiles } from './inline-code.js';

export interface ProtectedStore {
  dataDir: string;
  /** Every string the tool was given, for a tool whose arguments have no known names. */
  arguments?: string[];
  /** Ids of the rules held here. Asked for only when an action may name one. */
  ruleIds: () => string[];
  /** The user has been asked to approve an action and has not answered yet. */
  approvalPending?: boolean;
}

const RULES =
  'Audrey: only the user can confirm or remove a rule. Tell them which one and why; they can do it with `audrey rules` in their own terminal.';
const PROMPTS = 'Audrey: only the host reports prompts and tool calls to the hooks.';
const ADMIN = 'Audrey: only the user can turn on the admin tools.';
const STORE =
  'Audrey: its data directory is not open to changes from an agent. Use the memory tools or the audrey command, or ask the user.';
const OTHER_AGENT =
  "Audrey: an action is waiting for the user's approval. Let them answer before you start another agent.";

const RULE_ID = /\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/g;
const MANAGES = /\brules\b\W{0,12}(?:confirm|remove)\b/i;
const NAMES_AUDREY = /audrey|mcp-server\W{1,3}index/i;

// Looking at the store is no harm. A redirect or a copy into it is a step of its own.
const LEAVES_STORE = words(
  'ls ll stat file test [ [[ basename dirname realpath readlink echo printf cd pushd popd which ' +
    'type du df tree find cat less more head tail bat nl tac strings xxd od hexdump wc sort uniq ' +
    'cut grep egrep fgrep rg ag ack jq yq awk gawk diff cmp shasum sha256sum md5 md5sum cksum cp ' +
    'export set audrey for select case',
);
const REMOVES = words('rm rmdir unlink trash mv chmod chown chgrp');
const AGENTS = words('claude claude-code codex');

const isUnset = (values: string[] | undefined): boolean =>
  (values ?? []).every(value => /^(?:0|false|no|off)?$/i.test(value));

/** Whether a path leads to Audrey's command line, under whatever name. */
function isEntryPoint(path: string, directories: string[] = []): boolean {
  if (/(?:^|\/)(?:mcp-server\/index\.[cm]?[jt]s|audrey(?:-mcp)?(?:\.[cm]?js)?)$/.test(path)) {
    return true;
  }
  return directories.some(directory => {
    try {
      return realpathSync.native(absolutePath(path, directory)) === MCP_ENTRYPOINT;
    } catch {
      return false;
    }
  });
}

/** The arguments of a step that runs Audrey's command line, or undefined for any other. */
function audreyArguments(step: Step): string[] | undefined {
  const { program = '', programPath, operands, directories } = step;
  if (step.wraps) return undefined;
  if (/^audrey(?:-mcp)?$/.test(program)) return operands;
  if (programPath && isEntryPoint(programPath, directories)) return operands;
  if (!INTERPRETERS.has(program)) return undefined;
  const entry = operands.findIndex(operand => isEntryPoint(operand, directories));
  return entry === -1 ? undefined : operands.slice(entry + 1);
}

/** Whether a run of Audrey is told to use another store than the one to protect. */
function usesOtherStore(step: Step, store: ProtectedStore): boolean {
  const places = [
    ...(step.variables?.get('AUDREY_DATA_DIR') ?? []),
    ...(step.flags.has('data-dir') ? step.paths.filter(path => /[\\/]/.test(path)) : []),
  ].filter(path => !isEntryPoint(path));
  const inStore = (path: string): boolean =>
    path.includes(UNKNOWN) || reachesInto(store.dataDir, path, step.directories ?? [NOWHERE]);
  return places.length > 0 && !places.some(inStore);
}

/** Whether words in this order would confirm or remove a rule. */
function managesRules(args: string[]): boolean {
  const [command, verb] = args;
  if (command === undefined || !couldBe(command, 'rules')) return false;
  if (command === UNKNOWN && verb === undefined) return true;
  return verb !== undefined && ['confirm', 'remove'].some(name => couldBe(verb, name));
}

/** The same behind a program this does not know, which may be Audrey by another name. */
function mayManageRules({ program, operands }: Step): boolean {
  if (program === undefined || LEAVES_STORE.has(program)) return false;
  return operands.some(
    (operand, index) =>
      operand === 'rules' &&
      /^(?:confirm|remove)$/.test(operands[index + 1] ?? '') &&
      (operands[index + 2]?.includes(UNKNOWN) || operands[index + 2]?.search(RULE_ID) === 0),
  );
}

/** What a step does that only the user may, as the reason to give for denying it. */
function forbiddenStep(step: Step, store: ProtectedStore): string | undefined {
  const args = audreyArguments(step);
  if (args) {
    if (managesRules(args)) return RULES;
    if (!usesOtherStore(step, store)) {
      if (args[0] === 'hook') return PROMPTS;
      if (!isUnset(step.variables?.get('AUDREY_ENABLE_ADMIN_TOOLS'))) return ADMIN;
    }
    return undefined;
  }
  if (mayManageRules(step)) return RULES;
  if (store.approvalPending && AGENTS.has(step.program ?? '') && !step.wraps) return OTHER_AGENT;
  const text = step.unread ?? step.code;
  if (
    text !== undefined &&
    MANAGES.test(text) &&
    (NAMES_AUDREY.test(text) || text.includes(UNKNOWN))
  )
    return RULES;
  return changesStore(step, store) ? STORE : undefined;
}

function changesStore(step: Step, store: ProtectedStore): boolean {
  const { program, paths, directories = [NOWHERE], removes } = step;
  if (step.reads || step.looks) return false;
  const text = step.unread ?? step.code;
  if (text !== undefined && codeChangesStore(text, step.unread !== undefined, store)) return true;
  if (program !== undefined && LEAVES_STORE.has(program)) return false;
  if (program === 'sed' && ![...step.flags].some(flag => /^-?i/.test(flag))) return false;
  if (program === 'sqlite3' && step.flags.has('-readonly')) return false;
  const takesAway = removes === true || REMOVES.has(program ?? '');
  // Elsewhere a bare word is as likely a subcommand as a file in this folder.
  const takesFiles = program === undefined || OPERAND_PROGRAMS.has(program);
  const named = takesFiles ? paths : paths.filter(path => /[\\/~]|^\.|\.\w+$/.test(path));
  return named.some(path =>
    [path, ...path.split(':')].some(piece => {
      if (/\?.*(?:mode=ro|immutable=1)/.test(piece)) return false;
      return touchesStore(piece.split('?')[0]!, directories, store, takesAway);
    }),
  );
}

function touchesStore(
  path: string,
  directories: string[],
  { dataDir }: ProtectedStore,
  takesAway = false,
): boolean {
  if (path === '' || !reachesInto(dataDir, path, directories, takesAway)) return false;
  return !directories.every(directory =>
    isInOwnCheckout(absolutePath(path, directory), absolutePath(dataDir)),
  );
}

/** A project that somebody keeps inside the data directory is no part of the store. */
function isInOwnCheckout(path: string, store: string): boolean {
  let folder = path;
  while (folder.startsWith(`${store}/`)) {
    if (existsSync(`${folder}/.git`)) return true;
    folder = folder.slice(0, folder.lastIndexOf('/'));
  }
  return false;
}

/** Whether code names the store and may do more than read it. */
function codeChangesStore(code: string, unread: boolean, { dataDir }: ProtectedStore): boolean {
  const store = absolutePath(dataDir);
  const home = absolutePath('~');
  const names = [store, 'audrey.db'];
  if (store.startsWith(`${home}/`)) names.push(store.slice(home.length + 1));
  if (!names.some(name => code.includes(name))) return false;
  if (/mode=ro|immutable=1|readOnly["']?\s*:\s*true/i.test(code)) return mayChangeFiles(code);
  return unread || mayChangeFiles(code) || /sqlite/i.test(code);
}

/** The steps of a script the action runs, when it is a shell script that is there to read. */
function scriptSteps(step: Step): Step[] {
  const { program = '', programPath, operands, directories = [] } = step;
  const inShell = SHELLS.has(program);
  const file = inShell ? operands[0] : programPath;
  if (file === undefined || step.wraps || step.unread !== undefined) return [];
  return directories.flatMap(directory => {
    const script = readSmallFile(absolutePath(file, directory));
    if (script === undefined) return [];
    const shell = inShell || /^#!.*\b(?:ba|z|da|k)?sh\b/.test(script);
    return shell ? stepsOfCommand(script, { directories: [directory], settled: false }) : [];
  });
}

/** Why an action is denied to an agent, or undefined when it leaves Audrey alone. */
export function meddlesWithAudrey(action: RuleAction, store: ProtectedStore): string | undefined {
  const text = action.command ?? '';
  if (MANAGES.test(text)) {
    // Text that names a rule held here is meant for that rule, wherever it goes.
    const named = new Set(text.match(RULE_ID));
    if (named.size > 0 && store.ruleIds().some(id => named.has(id))) return RULES;
  }
  const directories = [action.cwd ? absolutePath(action.cwd) : absolutePath('.')];
  for (const steps of readingsOfAction(action)) {
    for (const step of [...steps, ...steps.flatMap(scriptSteps)]) {
      const reason = forbiddenStep(step, store);
      if (reason) return reason;
    }
    const looks = steps.every(step => step.looks !== undefined || step.reads !== undefined);
    if (!looks && store.arguments?.some(value => touchesStore(value, directories, store))) {
      return STORE;
    }
  }
  return undefined;
}
