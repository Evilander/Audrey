/**
 * `audrey rules`: shows the must-follow rules stated in this project, and lets
 * the user confirm or remove one.
 *
 * Listing is open to anyone. The other two are for the person the rules belong
 * to: an agent that could run them would lift the rule that has just stopped
 * it, or put one in force that the user never wrote. So they ask, on the
 * terminal the process belongs to and not on whatever its input is, and wait
 * for a typed answer. That keeps out a plain tool call and little else, because
 * a program can open a terminal of its own and type into it. What stops an
 * agent is Guard, which denies these commands to it wherever the hooks are
 * installed.
 */
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import type { Audrey } from '../src/audrey.js';
import { confirmRule, statedRules, type StatedRule } from '../src/preflight.js';

const USAGE = 'Use audrey rules [--json], audrey rules confirm <id> or audrey rules remove <id>';

export interface RulesCommandOptions {
  cwd: string;
  /** Puts a question to the person at the terminal. Left out where there is none. */
  ask?: (question: string) => string | undefined;
}

const MAX_ANSWER_BYTES = 256;

/**
 * Asks on the terminal itself. Its input and output have to be terminals too: a
 * tool call shares the terminal of the program that started it, and a question
 * there would come up in the middle of somebody's session.
 */
export function askOnTerminal(question: string): string | undefined {
  const [input, output] =
    process.platform === 'win32' ? ['\\\\.\\CONIN$', '\\\\.\\CONOUT$'] : ['/dev/tty', '/dev/tty'];
  const open: number[] = [];
  try {
    const reader = openSync(input, 'r');
    open.push(reader);
    const writer = openSync(output, 'w');
    open.push(writer);
    writeSync(writer, question);
    const buffer = Buffer.alloc(MAX_ANSWER_BYTES);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(reader, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (buffer.subarray(0, length).includes(0x0a)) break;
    }
    return buffer.toString('utf8', 0, length).split(/\r?\n/)[0]!.trim();
  } catch {
    return undefined;
  } finally {
    for (const file of open) closeSync(file);
  }
}

/** Stored text on one line, unable to move the cursor or pass for another rule. */
function shown(value: string): string {
  return value.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
}

function effectOf(rule: StatedRule): string {
  if (!rule.confirmed) {
    const place = rule.stated_in
      ? `found in ${shown(rule.stated_in)}`
      : 'saved without a record that you typed it';
    return `NOT CONFIRMED, so not enforced: ${place}`;
  }
  return rule.enforced
    ? 'held against actions it names'
    : 'shown to the agent only: it names no command, file or operation Guard can check';
}

function describe(rule: StatedRule): string {
  return `  ${rule.memory_id}  ${shown(rule.content)}\n      agent ${shown(rule.agent)}; ${effectOf(rule)}`;
}

function list(rules: StatedRule[]): string {
  if (rules.length === 0) return '[audrey] no must-follow rules in this project';
  const waiting = rules.filter(rule => !rule.confirmed).length;
  const count = `${rules.length} must-follow rule${rules.length === 1 ? '' : 's'}`;
  return [
    `[audrey] ${count} in this project${waiting > 0 ? `, ${waiting} not confirmed` : ''}`,
    ...rules.map(describe),
    ...(waiting > 0 ? ['  Put one in force with: audrey rules confirm <id>'] : []),
    '  Remove one with: audrey rules remove <id>',
  ].join('\n');
}

const EFFECTS = {
  confirm: 'Guard will hold every agent in this project to it.',
  remove: 'Guard will no longer hold any agent to it.',
};

/** Runs the command and returns what to print. */
export function rulesCommand(audrey: Audrey, argv: string[], options: RulesCommandOptions): string {
  const rules = statedRules(audrey, options.cwd);
  const [action, id, ...extra] = argv;
  if (action === undefined) return list(rules);
  if (action === '--json' && id === undefined) return JSON.stringify(rules, null, 2);
  if ((action !== 'confirm' && action !== 'remove') || id === undefined || extra.length > 0) {
    throw new Error(USAGE);
  }

  const refusal = `only the user can ${action} a rule, in their own terminal.`;
  if (!options.ask) throw new Error(refusal);
  const rule = rules.find(({ memory_id }) => memory_id === id);
  if (!rule) throw new Error(`no must-follow rule ${id} in this project. List them: audrey rules`);
  if (action === 'confirm' && rule.confirmed) {
    return `[audrey] already confirmed: ${shown(rule.content)}`;
  }
  const answer = options.ask(
    `${shown(rule.content)}\n${EFFECTS[action]} Type "${action}" to go on: `,
  );
  if (answer === undefined) throw new Error(refusal);
  if (answer.toLowerCase() !== action) return '[audrey] nothing changed';
  if (action === 'remove') {
    audrey.forget(id);
    return `[audrey] removed: ${shown(rule.content)}`;
  }
  confirmRule(audrey, id);
  const confirmed = statedRules(audrey, options.cwd).find(({ memory_id }) => memory_id === id);
  return `[audrey] confirmed: ${shown(rule.content)}\n      ${effectOf(confirmed ?? rule)}`;
}
