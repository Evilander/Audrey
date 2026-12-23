/**
 * `audrey rules`: shows the must-follow rules Guard holds an agent to in this
 * project, and removes one.
 *
 * Listing is open to anyone. Removing is for the person at the keyboard: an
 * agent that could run it would lift the rule that has just stopped it. So it
 * needs a terminal. No setting stands in for one: an agent can set a variable
 * for a process it starts.
 */
import type { Audrey } from '../src/audrey.js';
import { ruleEnforcementEnabled, rulesInForce, type RuleInForce } from '../src/preflight.js';

const USAGE = 'Use audrey rules [--json] or audrey rules remove <id>';

export interface RulesCommandOptions {
  cwd: string;
  /** Whether a person is at the terminal. */
  canRemove: boolean;
}

function describe(rule: RuleInForce): string {
  const effect = !rule.enforced
    ? 'shown to the agent only: it names no command, file or operation'
    : ruleEnforcementEnabled()
      ? 'held against actions it names'
      : 'advice only until AUDREY_RULE_ENFORCEMENT=on';
  return `  ${rule.memory_id}  ${rule.content}\n      agent ${rule.agent}; ${effect}`;
}

/** Runs the command and returns what to print. */
export function rulesCommand(audrey: Audrey, argv: string[], options: RulesCommandOptions): string {
  const rules = rulesInForce(audrey, options.cwd);
  const [action, id, ...extra] = argv;
  if (action === undefined) {
    if (rules.length === 0) return '[audrey] no must-follow rules in this project';
    const count = `${rules.length} must-follow rule${rules.length === 1 ? '' : 's'}`;
    return [
      `[audrey] ${count} in this project`,
      ...rules.map(describe),
      '  Remove one with: audrey rules remove <id>',
    ].join('\n');
  }
  if (action === '--json' && id === undefined) return JSON.stringify(rules, null, 2);
  if (action !== 'remove' || id === undefined || extra.length > 0) throw new Error(USAGE);

  if (!options.canRemove) {
    throw new Error('removing a rule needs a person at a terminal. Run this yourself.');
  }
  const rule = rules.find(({ memory_id }) => memory_id === id);
  if (!rule) throw new Error(`no must-follow rule ${id} in this project. List them: audrey rules`);
  audrey.forget(id);
  return `[audrey] removed: ${rule.content}`;
}
