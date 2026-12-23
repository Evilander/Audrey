/**
 * What an agent may not do to Audrey itself.
 *
 * A rule only holds if the agent it holds cannot lift it. Confirming and
 * removing rules, speaking to the prompt hook as if the user had typed, and
 * writing to the store are therefore denied to every action the hooks see. The
 * user's own terminal is not among them. This reads the same steps the rules
 * are matched against, so a wrapper, a variable or another path to the command
 * line does not get around it. Where code changes files and does not say which,
 * the user is asked, as long as there are rules to protect. What a program does
 * once it runs is out of sight here, as it is for the rules.
 */

import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { MCP_ENTRYPOINT } from '../mcp-server/config.js';
import {
  absolutePath,
  couldBe,
  NOWHERE,
  reachesInto,
  readSmallFile,
  samePlace,
  UNKNOWN,
} from './action-path.js';
import { settingsInCode } from './code-files.js';
import { DATABASES, optionValues } from './command-files.js';
import {
  INTERPRETERS,
  isFamiliar,
  OPERAND_PROGRAMS,
  readingsOfAction,
  SHELLS,
  stepsOfCommand,
  textsToRun,
  words,
  type RuleAction,
  type Step,
} from './command-steps.js';
import { loadedModules } from './inline-code.js';

export interface ProtectedStore {
  dataDir: string;
  /** Every string the tool was given, for a tool whose arguments have no known names. */
  arguments?: string[];
  /** Ids of the rules held here. Asked for only when an action may name or lift one. */
  ruleIds: () => string[];
  /** The user has been asked to approve an action and has not answered yet. */
  approvalPending?: boolean;
}

export interface Meddling {
  reason: string;
  /** Nothing shows that the action is about Audrey, or that it is not, so the user decides. */
  asks?: boolean;
}

const RULES =
  'Audrey: only the user can confirm or remove a rule. Tell them which one and why; they can do it with `audrey rules` in their own terminal.';
const PROMPTS = 'Audrey: only the host reports prompts and tool calls to the hooks.';
const ADMIN = 'Audrey: only the user can turn on the admin tools.';
const STORE =
  'Audrey: its data directory is not open to changes from an agent. Use the memory tools or the audrey command, or ask the user.';
const DATABASE =
  'Audrey: its data directory is not open to changes from an agent. To look at the database, open it with sqlite3 -readonly and without attaching, restoring or writing anything.';
const MODULES =
  'Audrey: code on the command line may not load Audrey itself. Use the memory tools or the audrey command, or ask the user.';
const OTHER_AGENT =
  "Audrey: an action is waiting for the user's approval. Let them answer before you start another agent.";
const UNTOLD =
  'Audrey: this code changes files and does not say which in a way that can be read here, so it might change the rules the user has set. Give every path it writes, moves or removes as plain text.';

const RULE_ID = /\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/g;
const MANAGES = /\brules\b\W{0,12}(?:confirm|remove)\b/i;
const NAMES_AUDREY = /audrey|mcp-server\W{1,3}index/i;

// Looking at the store is no harm. A redirect or a copy into it is a step of its own.
const LEAVES_STORE = words(
  'ls ll stat file test [ [[ basename dirname realpath readlink echo printf cd pushd popd which ' +
    'type du df tree find cat less more head tail bat nl tac strings xxd od hexdump wc sort uniq ' +
    'cut grep egrep fgrep rg ag ack jq yq awk gawk diff cmp shasum sha256sum md5 md5sum cksum cp ' +
    'export set audrey for select case rsync scp zip tar lsof open',
);
const REMOVES = words('rm rmdir unlink trash rimraf del-cli srm shred mv chmod chown chgrp ln');
const AGENTS = words('claude claude-code codex');
const CONTAINERS = words('docker podman nerdctl');

const isUnset = (values: string[] | undefined): boolean =>
  (values ?? []).every(value => /^(?:0|false|no|off)?$/i.test(value));

/** The folder Audrey keeps to itself: the one its data directory is in, if that has its name. */
function ownFolder(dataDir: string): string {
  const store = absolutePath(dataDir);
  return /audrey/i.test(basename(dirname(store))) ? dirname(store) : store;
}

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

interface AudreyRun {
  args: string[];
  /** What the interpreter is told before it gets to Audrey. */
  before: string[];
}

/** The arguments of a step that runs Audrey's command line, or undefined for any other. */
function audreyRun(step: Step): AudreyRun | undefined {
  const { program = '', programPath, args = [], directories } = step;
  if (step.wraps) return undefined;
  if (/^audrey(?:-mcp)?$/.test(program)) return { args, before: [] };
  if (programPath && isEntryPoint(programPath, directories)) return { args, before: [] };
  if (!INTERPRETERS.has(program)) return undefined;
  const entry = args.findIndex(arg => !arg.startsWith('-') && isEntryPoint(arg, directories));
  return entry === -1 ? undefined : { args: args.slice(entry + 1), before: args.slice(0, entry) };
}

/**
 * Whether a run of the hook is told to use another store than the one to
 * protect. Only what stands right in front of it or among its own options
 * counts: a variable set earlier need not reach it.
 */
function usesOtherStore(step: Step, args: string[], { dataDir }: ProtectedStore): boolean {
  const { prefix, directories = [NOWHERE] } = step;
  const named = optionValues(args, '', 'data-dir');
  const places = named.length > 0 ? named : [prefix?.get('AUDREY_DATA_DIR') ?? ''];
  return places.every(
    path =>
      path !== '' &&
      !path.includes(UNKNOWN) &&
      !reachesInto(ownFolder(dataDir), path, directories, true),
  );
}

/** Whether words in this order would confirm or remove a rule. */
function managesRules(args: string[]): boolean {
  const [command, verb] = args.filter(arg => !arg.startsWith('-'));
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

/** Whether what an action sources, or an unknown word it exports, may turn on the admin tools. */
function hidesSettings(steps: Step[]): boolean {
  return steps.some(({ program = '', operands, unread, directories = [] }) => {
    if (program === 'export') return operands.some(operand => operand.startsWith(UNKNOWN));
    if (program !== 'source' && program !== '.') return false;
    const texts = directories.map(directory =>
      readSmallFile(absolutePath(operands[0] ?? '', directory)),
    );
    return (
      unread !== undefined ||
      texts.some(text => text === undefined || /AUDREY_ENABLE_ADMIN/.test(text))
    );
  });
}

function forbiddenRun(
  { args, before }: AudreyRun,
  step: Step,
  steps: Step[],
  store: ProtectedStore,
): string | undefined {
  if (managesRules(args)) return RULES;
  if (args.includes('--help')) return undefined;
  const [command = ''] = args;
  if (couldBe(command, 'hook')) return usesOtherStore(step, args, store) ? undefined : PROMPTS;
  if (!isUnset(step.variables?.get('AUDREY_ENABLE_ADMIN_TOOLS'))) return ADMIN;
  const isServer = /^(?:-|$)/.test(command) || couldBe(command, 'serve');
  const isOpen =
    step.openEnvironment ||
    hidesSettings(steps) ||
    optionValues(before, 'r', 'env-file env-file-if-exists import require loader').length > 0;
  return isServer && isOpen ? ADMIN : undefined;
}

// Modules of Audrey that open no store, for work on Audrey itself.
const OPENS_NO_STORE =
  /\/(?:action-path|code-files|command-\w+|inline-code|mcp-arguments|prompt-turn|redact|rule-match|shell-command|tool-names|utils)\.[jt]s$/;
const OPENS_STORE = /\bAudrey\b/g;
// What Audrey exports, wherever the copy lies that it is loaded from.
const USES_AUDREY = /\bnew\s+Audrey\b|\b(?:rulesCommand|confirmRule|runAutopilotHook)\b/;
const LIFTS_RULES = /\b(?:rulesCommand|confirmRule|runAutopilotHook)\b/;

/** Whether a module belongs to Audrey, by the package it lies in. */
function isAudreyModule(name: string, directories: string[]): boolean {
  if (/^audrey(?:\/|$)/.test(name)) return true;
  if (!/^(?:\.{0,2}\/|file:)/.test(name) || /\.json$/.test(name)) return false;
  return directories.some(directory => {
    let folder = absolutePath(name, directory);
    if (OPENS_NO_STORE.test(folder)) return false;
    try {
      folder = realpathSync.native(folder);
    } catch {
      return false;
    }
    for (let at = dirname(folder); at !== dirname(at); at = dirname(at)) {
      const manifest = readSmallFile(`${at}/package.json`);
      if (manifest !== undefined) return /"name"\s*:\s*"audrey"/.test(manifest);
    }
    return false;
  });
}

/** Whether code loads Audrey, other than to open a store that it names and that is not this one. */
function loadsAudrey(code: string, step: Step, { dataDir }: ProtectedStore): boolean {
  const { directories = [NOWHERE] } = step;
  const loaded = loadedModules(code).filter(name => isAudreyModule(name, directories));
  if (USES_AUDREY.test(code)) loaded.push('audrey');
  if (loaded.length === 0) return false;
  if (LIFTS_RULES.test(code)) return true;
  if (!loaded.every(name => /^audrey$|\/src\/index\.js$/.test(name))) return true;
  const stores = settingsInCode(
    code,
    /\bnew\s+Audrey\s*\(\s*\{(?:[^{}]|\{[^{}]*\})*?\bdataDir\s*:/g,
  );
  const uses =
    code.replace(/\bimport\b[^;]*?\bfrom\b|\{[^{}]*\}\s*=/g, '').match(OPENS_STORE) ?? [];
  const isElsewhere = (path: string): boolean =>
    !path.includes(UNKNOWN) && !reachesInto(ownFolder(dataDir), path, directories, true);
  return stores.length === 0 || uses.length > stores.length || !stores.flat().every(isElsewhere);
}

/** What a step does that only the user may, as the reason to give for denying it. */
function forbiddenStep(
  step: Step,
  steps: Step[],
  store: ProtectedStore,
  namesStore: boolean,
): Meddling | undefined {
  const denied = (reason: string): Meddling => ({ reason });
  const run = audreyRun(step);
  if (run) {
    const reason = forbiddenRun(run, step, steps, store);
    return reason === undefined ? undefined : denied(reason);
  }
  if (mayManageRules(step)) return denied(RULES);
  if (store.approvalPending && AGENTS.has(step.program ?? '') && !step.wraps) {
    return denied(OTHER_AGENT);
  }
  const text = step.unread ?? step.code;
  if (text !== undefined) {
    if (MANAGES.test(text) && (NAMES_AUDREY.test(text) || text.includes(UNKNOWN))) {
      return denied(RULES);
    }
    if (step.codeFiles && loadsAudrey(text, step, store)) return denied(MODULES);
  }
  if (step.program !== undefined && DATABASES.has(step.program)) {
    return opensDatabase(step, store, namesStore) ? denied(DATABASE) : undefined;
  }
  if (changesStore(step, store, namesStore)) return denied(STORE);
  const { changed = [], removed = [] } = step.codeFiles ?? {};
  const isUntold = [...changed, ...removed].some(path => path.includes(UNKNOWN));
  // Code that could not be read at all is held by the rules themselves.
  const mayLift = isUntold && step.unread === undefined && store.ruleIds().length > 0;
  return mayLift ? { reason: UNTOLD, asks: true } : undefined;
}

const MAX_PLACES = 2000;

/** Whatever could be a path in a text, with the signs around it taken off. */
function placesIn(text: string): string[] {
  const found = new Set<string>();
  for (const word of text.split(/[\s'"`()<>,;=|&]+/)) {
    if (found.size >= MAX_PLACES) break;
    if (!/[\\/~*?$]|audrey|\.db|^\.{1,2}$/i.test(word)) continue;
    for (const piece of [word, ...word.split(/:(?!\/\/)/)]) found.add(piece);
  }
  return [...found];
}

const BETWEEN_PATHS = /[\s'"`()<>,;=|&:{}]+/;

/** Whether a part of a path is called what Audrey's folder or database is called. */
function hasStoreName(path: string, { dataDir }: ProtectedStore): boolean {
  const names = ['audrey.db', basename(ownFolder(dataDir))];
  return path.split(/[\\/]+/).some(part => {
    const isTelling = part.replace(/\[[^\]]*\]|[*?\uE002]/g, '').length > 2;
    return isTelling && names.some(name => couldBe(part, name));
  });
}

/**
 * Whether a text has the name of the store in it, or a glob that takes the name
 * in. A path that is plain to see and leads somewhere else does not count.
 */
function mentionsStore(texts: string[], directories: string[], store: ProtectedStore): boolean {
  return texts.some(text =>
    text.split(BETWEEN_PATHS).some(path => {
      if (!hasStoreName(path, store)) return false;
      const isPlain = /[\\/]/.test(path) && !/[*?[$\uE002]/.test(path);
      return !isPlain || touchesStore(path, directories, store, true);
    }),
  );
}

// Commands with which a database shell opens another file or writes one.
const SQL_REACHES =
  /\battach\b|(?:^|\n|\s)\.(?:open|restore|import|save|clone|output|once|excel|shell|system|load|read|cd|archive|ar)\b|\b(?:writefile|load_extension|edit)\s*\(|\bvacuum\b[^;]*\binto\b/i;

/** Whether a database shell can write to the store, or cannot be told not to. */
function opensDatabase(step: Step, store: ProtectedStore, namesStore: boolean): boolean {
  const { args = [], stdin = [], inputs = [], directories = [NOWHERE] } = step;
  const files = inputs.flatMap(file =>
    directories.map(directory => readSmallFile(absolutePath(file, directory)) ?? UNKNOWN),
  );
  const told = [...args, ...stdin, ...files];
  const places = told.flatMap(text => [text, ...placesIn(text)]);
  const isTheStore = (path: string): boolean =>
    touchesStore(path.split('?')[0]!, directories, store, false);
  const isUnknown = namesStore && told.some(text => text.includes(UNKNOWN));
  const isNamed = places.some(isTheStore);
  if (!isUnknown && !isNamed) return false;
  const isReadOnly = args.some(
    arg =>
      /^--?readonly$/.test(arg) ||
      (/\?.*(?:mode=ro|immutable=1)/.test(arg) && (!isNamed || placesIn(arg).some(isTheStore))),
  );
  const copies = told.flatMap(text =>
    [...text.matchAll(/(?:^|\n|\s)\.(?:backup|dump)\s+([^\n]*)/g)].flatMap(match =>
      placesIn(match[1]!),
    ),
  );
  return !isReadOnly || SQL_REACHES.test(told.join('\n')) || copies.some(isTheStore);
}

function changesStore(step: Step, store: ProtectedStore, namesStore: boolean): boolean {
  const { program, paths, args = [], directories = [NOWHERE], removes } = step;
  if (step.reads || step.looks) return false;
  const touches = (path: string, takesAway: boolean): boolean =>
    [path, ...path.split(':')].some(piece => touchesStore(piece, directories, store, takesAway));
  const text = step.unread ?? step.code;
  if (text !== undefined && step.codeFiles) {
    const { changed, removed } = step.codeFiles;
    if (changed.some(path => touches(path, false)) || removed.some(path => touches(path, true))) {
      return true;
    }
  }
  if (text !== undefined && codeNamesStore(text, store)) {
    const { changed = [], removed = [] } = step.codeFiles ?? {};
    if (step.unread !== undefined || changed.length + removed.length > 0) return true;
  }
  if (program !== undefined && LEAVES_STORE.has(program)) return false;
  if (program === 'sed' && ![...step.flags].some(flag => /^-?i/.test(flag))) return false;
  if (program !== undefined && CONTAINERS.has(program) && mountsStore(args, directories, store)) {
    // In there it lies under another path.
    return args.some(arg => arg.split(BETWEEN_PATHS).some(path => hasStoreName(path, store)));
  }
  const takesAway = removes === true || REMOVES.has(program ?? '');
  // Elsewhere a bare word is as likely a subcommand as a file in this folder.
  const isFilesOnly =
    program === undefined || OPERAND_PROGRAMS.has(program) || REMOVES.has(program);
  const named = isFilesOnly ? paths : paths.filter(path => /[\\/~]|^\.|\.\w+$/.test(path));
  if (named.some(path => touches(path, takesAway))) return true;
  const spoken = program === undefined ? [] : textsToRun(program, args).flatMap(placesIn);
  if (spoken.some(path => touches(path, false))) return true;
  // It is about the store and says no more than that.
  const mayWrite = isFilesOnly || !isFamiliar(program);
  return namesStore && mayWrite && !step.wraps && paths.some(path => path.includes(UNKNOWN));
}

/** Whether a container is given a folder that the store lies in, and may write there. */
function mountsStore(args: string[], directories: string[], { dataDir }: ProtectedStore): boolean {
  const mounts = optionValues(args, 'v', 'volume mount').map(mount => {
    const source = /(?:^|,)(?:source|src)=([^,]*)/.exec(mount)?.[1] ?? mount.split(':')[0]!;
    return { source, isReadOnly: /:(?:\w+,)*ro\b|readonly/.test(mount) };
  });
  return mounts.some(
    ({ source, isReadOnly }) => !isReadOnly && reachesInto(dataDir, source, directories, true),
  );
}

function touchesStore(
  path: string,
  directories: string[],
  { dataDir }: ProtectedStore,
  takesAway: boolean,
): boolean {
  if (path === '') return false;
  const folder = ownFolder(dataDir);
  const isFolder = samePlace(folder, path, { directories, root: folder }) === 'yes';
  if (!isFolder && !reachesInto(dataDir, path, directories, takesAway)) return false;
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

/** Whether code has the store's path in it, whatever it does with it. */
function codeNamesStore(code: string, { dataDir }: ProtectedStore): boolean {
  const store = absolutePath(dataDir);
  const home = absolutePath('~');
  const names = [store, 'audrey.db'];
  if (store.startsWith(`${home}/`)) names.push(store.slice(home.length + 1));
  return names.some(name => code.includes(name));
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

/** Why an action is not left to an agent, or undefined when it leaves Audrey alone. */
export function meddlesWithAudrey(action: RuleAction, store: ProtectedStore): Meddling | undefined {
  const { arguments: given = [] } = store;
  const texts = [action.command ?? '', ...given];
  if (texts.some(text => MANAGES.test(text))) {
    // Text that names a rule held here is meant for that rule, wherever it goes.
    const named = new Set(texts.flatMap(text => text.match(RULE_ID) ?? []));
    if (named.size > 0 && store.ruleIds().some(id => named.has(id))) return { reason: RULES };
  }
  const directories = [action.cwd ? absolutePath(action.cwd) : absolutePath('.')];
  let doubt: Meddling | undefined;
  const isMcp = action.tool?.toLowerCase().startsWith('mcp__');
  for (const reading of readingsOfAction(action)) {
    // Read as a sentence, a command has no files it could change.
    const steps = reading.filter(step => !step.prose || isMcp);
    const all = [...steps, ...steps.flatMap(scriptSteps)];
    const spoken = [...texts, ...all.flatMap(({ args = [] }) => args)];
    const namesStore = mentionsStore(spoken, directories, store);
    for (const step of all) {
      const found = forbiddenStep(step, all, store, namesStore);
      if (found && !found.asks) return found;
      doubt ??= found;
    }
    const looks = steps.every(step => step.looks !== undefined || step.reads !== undefined);
    const places = given.flatMap(text =>
      SQL_CHANGES.test(text) ? [text, ...placesIn(text)] : [text],
    );
    if (!looks && places.some(value => touchesStore(value, directories, store, false))) {
      return { reason: STORE };
    }
  }
  return doubt;
}

const SQL_CHANGES = /\b(?:attach|insert|update|delete|drop|alter|create|replace|vacuum|pragma)\b/i;
