/**
 * `audrey rules`: shows the must-follow rules stated in this project, and lets
 * the user confirm or remove one.
 *
 * Listing is open to anyone. The other two are for the person the rules belong
 * to: an agent that could run them would lift the rule that has just stopped
 * it, or put one in force that the user never wrote. A terminal is asked for,
 * which keeps out a plain tool call and little else, because a program can
 * open a terminal of its own. What stops an agent is Guard, which denies these
 * commands to it wherever the hooks are installed.
 */
import type { Audrey } from '../src/audrey.js';
import { confirmRule, statedRules, type StatedRule } from '../src/preflight.js';

const USAGE = 'Use audrey rules [--json], audrey rules confirm <id> or audrey rules remove <id>';

export interface RulesCommandOptions {
  cwd: string;
  /** Whether the command runs in a terminal, where a person can be. */
  inTerminal: boolean;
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

/** Runs the command and returns what to print. */
export function rulesCommand(audrey: Audrey, argv: string[], options: RulesCommandOptions): string {
  const rules = statedRules(audrey, options.cwd);
  const [action, id, ...extra] = argv;
  if (action === undefined) return list(rules);
  if (action === '--json' && id === undefined) return JSON.stringify(rules, null, 2);
  if ((action !== 'confirm' && action !== 'remove') || id === undefined || extra.length > 0) {
    throw new Error(USAGE);
  }

  if (!options.inTerminal) {
    throw new Error(
      `only the user can ${action} a rule. Run this command yourself, in your own terminal.`,
    );
  }
  const rule = rules.find(({ memory_id }) => memory_id === id);
  if (!rule) throw new Error(`no must-follow rule ${id} in this project. List them: audrey rules`);
  if (action === 'remove') {
    audrey.forget(id);
    return `[audrey] removed: ${shown(rule.content)}`;
  }
  if (rule.confirmed) return `[audrey] already confirmed: ${shown(rule.content)}`;
  confirmRule(audrey, id);
  const confirmed = statedRules(audrey, options.cwd).find(({ memory_id }) => memory_id === id);
  return `[audrey] confirmed: ${shown(rule.content)}\n      ${effectOf(confirmed ?? rule)}`;
}
