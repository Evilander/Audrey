/**
 * The commands among the arguments of an MCP tool.
 *
 * `mcp__shell__run` may take what it runs as `command`, `cmd`, `script`, `argv`
 * or `text`. Each server names its arguments as it likes, so what a tool is
 * called and what an argument is called both say whether a text is there to be
 * run or to be read by somebody. The commands come back as one shell script,
 * to be matched the way a shell call is.
 */

import { INTERPRETERS, programName, PROGRAMS, words } from './command-steps.js';
import { mcpOperation, mcpReadingVerb } from './tool-names.js';

type Arguments = Record<string, unknown>;

const RUNS_THINGS = words(
  'run exec execute shell terminal command cmd bash zsh sh powershell ssh eval evaluate script ' +
    'process spawn repl console invoke job keys type sandbox kernel notebook code',
);
const HOLDS_COMMAND =
  /^(?:command|cmd|commands|cmds|script|scripts|shell|bash|sh|exec|run|argv|args?|arguments|keys|line|stdin)$/i;
const HOLDS_CODE =
  /^(?:code|source|python|py|javascript|js|typescript|ts|snippet|program|expression)$/i;
// Written for a person, or a name or place, whatever tool it is given to.
const TELLS_ABOUT =
  /^(?:title|description|reason|justification|explanation|summary|name|label|cwd|path|file|directory|url|id|session\w*)$/i;
// Text that a tool which runs nothing passes on.
const HOLDS_TEXT =
  /^(?:body|message|comment|content|contents|text|subject|note|notes|prompt|query|q|search|instructions?|markdown|html|input|caption|details?|new_str(?:ing)?|old_str(?:ing)?|patch|diff|data)$/i;
const NAMES_PROGRAM = /^(?:command|cmd|program|executable|binary|bin|tool)$/i;
const HOLDS_WORDS = /^(?:args?|argv|arguments|params|parameters|options|flags)$/i;

const MAX_COMMANDS = 50;
const MAX_NESTING = 6;

const inQuotes = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;
const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

const startsWithProgram = (text: string): boolean => {
  const name = programName(text.trim().split(/\s+/)[0] ?? '');
  return PROGRAMS.has(name) || INTERPRETERS.has(name) || name === 'audrey';
};

/** An object that was handed over as JSON text. */
function parsed(text: string): unknown {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The git command that `git_push` stands for, with the switches that are on. */
function namedCommand(tool: string, input: Arguments): string | undefined {
  const switches = Object.entries(input)
    .filter(([, value]) => value === true || value === 'true')
    .map(
      ([key]) =>
        `--${key
          .replace(/([a-z])([A-Z])/g, '$1-$2')
          .replaceAll('_', '-')
          .toLowerCase()}`,
    )
    .filter(name => /^--[a-z][a-z-]*$/.test(name));
  const [, server = ''] = tool.split('__');
  const operation = mcpOperation(tool);
  const named = [...server.toLowerCase().split(/[^a-z0-9]+/), ...operation];
  const program = Math.max(...named.map((word, index) => (PROGRAMS.has(word) ? index : -1)));
  if (program !== -1) return [...named.slice(program), ...switches].join(' ');
  return switches.length > 0 ? [operation.join('-'), ...switches].join(' ') : undefined;
}

/** What an MCP tool is given to run, as a shell script, or undefined when that is nothing. */
export function commandsInArguments(tool: string, input: Arguments): string | undefined {
  const isLook = mcpReadingVerb(tool) !== undefined;
  const [, server = ''] = tool.toLowerCase().split('__');
  const runs =
    !isLook &&
    [...server.split(/[^a-z0-9]+/), ...mcpOperation(tool)].some(word => RUNS_THINGS.has(word));
  const isScripting = /javascript|\bjs\b|node|browser|page|typescript/i.test(
    tool.replaceAll('_', ' '),
  );
  const commands: string[] = [];

  const readText = (key: string, text: string, depth: number): void => {
    const object = parsed(text);
    if (object !== undefined && typeof object === 'object') return walk(key, object, depth + 1);
    if (TELLS_ABOUT.test(key)) return;
    if (HOLDS_CODE.test(key) && !startsWithProgram(text)) {
      const interpreter =
        isScripting || /^(?:javascript|js|typescript|ts)$/i.test(key) ? 'node -e' : 'python3 -c';
      if (!isLook) commands.push(`${interpreter} ${inQuotes(text)}`);
    } else if (HOLDS_COMMAND.test(key) || HOLDS_CODE.test(key)) commands.push(text);
    else if (startsWithProgram(text) && (runs || (!isLook && !HOLDS_TEXT.test(key)))) {
      commands.push(text);
    } else if (runs && /[\n;|&]/.test(text) && HOLDS_TEXT.test(key)) commands.push(text);
  };

  const readList = (key: string, list: unknown[], depth: number): void => {
    const texts = list.filter(isText);
    const areCommands =
      /^(?:commands|cmds|scripts)$/i.test(key) ||
      texts.some(text => /\s/.test(text) && startsWithProgram(text));
    if (texts.length < list.length || areCommands) {
      for (const item of list) walk(key, item, depth + 1);
    } else if (HOLDS_COMMAND.test(key) || (!isLook && startsWithProgram(texts[0] ?? ''))) {
      commands.push(texts.map(inQuotes).join(' '));
    }
  };

  const walk = (key: string, value: unknown, depth: number): void => {
    if (depth > MAX_NESTING || commands.length >= MAX_COMMANDS) return;
    if (isText(value)) return readText(key, value, depth);
    if (Array.isArray(value)) return readList(key, value, depth);
    if (!value || typeof value !== 'object') return;
    const entries = Object.entries(value as Arguments);
    const program = entries.find(([name, one]) => NAMES_PROGRAM.test(name) && isText(one));
    const given = entries.find(([name, one]) => HOLDS_WORDS.test(name) && Array.isArray(one));
    if (program && given) {
      const rest = (given[1] as unknown[]).map(word => inQuotes(String(word)));
      commands.push([program[1] as string, ...rest].join(' '));
    }
    for (const [name, one] of entries) {
      if (program && given && (name === program[0] || name === given[0])) continue;
      walk(name, one, depth + 1);
    }
  };

  walk('', input, 0);
  const named = isLook ? undefined : namedCommand(tool, input);
  if (named) commands.push(named);
  if (commands.length < 2) return commands[0];
  // Kept apart, so that a quote left open in one does not take in the next.
  return commands.map(command => `sh -c ${inQuotes(command)}`).join('\n');
}
