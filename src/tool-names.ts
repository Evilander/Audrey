/** What a host tool's name says about the call: an edit, or an MCP call that only looks. */

const words = (value: string): Set<string> => new Set(value.split(' '));

export const EDIT_TOOLS = words('edit multiedit write notebookedit apply_patch');

const READING_VERBS = words('get list read search fetch find describe view show query lookup');
// `issue_read` and `browser_snapshot` put the verb last. The other verbs are
// also nouns there: `create_view` views nothing.
const TRAILING_READS = words('get list read search snapshot screenshot');
const CHANGING_VERBS = words(
  'add apply clear close commit create delete deploy drop edit enable disable execute insert ' +
    'install make mark merge modify move patch post publish push put refresh remove rename ' +
    'replace reset run save send set share sort start stop submit sync toggle update upload write',
);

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
  const [first] = operation;
  const last = operation.at(-1);
  if (first === undefined || last === undefined) return undefined;
  if (READING_VERBS.has(first)) return first;
  return TRAILING_READS.has(last) && !CHANGING_VERBS.has(first) ? last : undefined;
}
