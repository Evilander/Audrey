/** What a host tool's name says about the call: an edit, or an MCP call that only looks. */

const words = (value: string): Set<string> => new Set(value.split(' '));

export const EDIT_TOOLS = words('edit multiedit write notebookedit apply_patch');

const READING_VERBS = words('get list read search fetch find describe view show lookup');
// `issue_read` and `browser_snapshot` put the verb last. The other verbs are
// also nouns there: `create_view` views nothing.
const TRAILING_READS = words('get list read search snapshot screenshot');
// One of these anywhere in a name says that the call may change something:
// `find_and_replace`, `get_or_create_user`. So does a verb that runs whatever
// it is given.
const CHANGING_VERBS = words(
  'add apply approve archive assign attach buy cancel change clear click close convert copy ' +
    'create delete destroy detach disable dismiss dispatch drop edit empty enable erase eval ' +
    'evaluate exec execute fill generate grant insert install invite invoke kill launch make mark ' +
    'modify move pause pay publish purge push put rebase refresh register reject remove rename ' +
    'replace reply rerun reset resolve restart restore resume retry revert revoke rotate save ' +
    'send set share sign sort start stop submit subscribe sync terminate toggle transfer trash ' +
    'trigger truncate undo uninstall unlock unsubscribe update upload upsert wipe withdraw write',
);
// Just as often the thing that is looked at: `get_commit`, `get_merge_status`.
const VERBS_OR_NOUNS = words(
  'call commit deploy import merge patch post query release request run',
);
// Behind one of those words, these make it a noun.
const AFTER_A_NOUN = words(
  'at by config count details events for from history id in info list log logs metadata of on ' +
    'output report result results state status summary with',
);
const JOINS_VERBS = words('and or then');

/** `mcp__fs__writeFile` -> ['write', 'file'], without the server's own name in front. */
function mcpOperation(tool: string): string[] {
  const split = (name: string): string[] =>
    name
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  const [, server = '', ...rest] = tool.split('__');
  const operation = split(rest.join(' '));
  const own = new Set(split(server));
  while (operation.length > 1 && own.has(operation[0]!) && !READING_VERBS.has(operation[0]!)) {
    operation.shift();
  }
  return operation;
}

/**
 * The verb that makes an MCP call a look at something, or undefined when the
 * name leaves open that it changes something. `get_deployment` deploys nothing.
 */
export function mcpReadingVerb(tool: string): string | undefined {
  const operation = mcpOperation(tool);
  const [first = '', last = ''] = [operation[0], operation.at(-1)];
  const leads = READING_VERBS.has(first);
  if (!leads && !TRAILING_READS.has(last)) return undefined;
  const mayChange = operation.some((word, index) => {
    if (CHANGING_VERBS.has(word) || JOINS_VERBS.has(word)) return true;
    if (!VERBS_OR_NOUNS.has(word)) return false;
    const next = operation[index + 1];
    // `pull_request_read` reads a request, `run_list` may run one.
    if (!leads) return index === 0 || index !== operation.length - 2;
    return next !== undefined && !AFTER_A_NOUN.has(next);
  });
  if (mayChange) return undefined;
  return leads ? first : last;
}
