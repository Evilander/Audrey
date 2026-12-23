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
  'add apply approve archive assign attach ban buy cancel change clear click close convert copy ' +
    'create del delete destroy detach disable dismiss dispatch drop edit empty enable erase eval ' +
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
  'artifact artifacts asset assets at by comment comments config count details diff events files ' +
    'for from history id in info job jobs list log logs metadata of on output report result ' +
    'results review reviews state status summary usage with',
);
const JOINS_VERBS = words('and or then');
// What tools are known to look at, and the words that go with it. A name with
// any other word in it may do something nobody has listed as a verb.
const LOOKED_AT = words(
  'access account action active activity ad address agent alert alias all analysis analytics ' +
    'annotation answer api app application area article artifact asset attachment attribute audio ' +
    'audit auth author authors availability available avatar balance bill billing binary blob board ' +
    'body bookmark bot branch brand browser bucket budget bug bugs build builds bulk business ' +
    'cache calendar campaign capability capabilities capture card cart case catalog category ' +
    'certificate certs channel chart chat check checks chunk city class client cluster code ' +
    'codebase collaborator collection color column comment community company component condition ' +
    'config configuration connection connector console contact container content contents context ' +
    'contributor conversation cookie cost count country coupon credential credit currency current ' +
    'customer cve cycle dashboard data database dataset date day default definition dependency ' +
    'dependencies deployment description design desktop detail details device diagnostics diff ' +
    'diffs dimension directory discussion disk display doc docs document documentation domain ' +
    'draft drive email emoji employee endpoint engine entity entry environment environments env ' +
    'error event example exception experiment export expense extension failure family favorite ' +
    'feature feed feedback field figma file filter flag folder follower font forecast form frame ' +
    'friend full function gallery game gist goal graph group guide header health help highlight ' +
    'history holiday home host hour id ids identity image inbox index info information input ' +
    'insight instance integration interaction inventory invoice issue issues item items iteration ' +
    'job journal json key keyword label language latest layer layout lead library license line ' +
    'link links lists locale location log logs mail mailbox map market me media meeting member ' +
    'members memory memories mention menu message messages meta metadata method metric metrics ' +
    'milestone mine model module month name namespace network news next node note notebook notes ' +
    'notification number object offer office one open option order organisation organization org ' +
    'origin output overview owner owners package page pages panel parameter params parent part ' +
    'participant password path payment peer people performance period permission person phone photo ' +
    'pipeline plan platform player playlist plugin point policy pool popular port position ' +
    'post postgres price pricing priority privacy private process product profile program progress ' +
    'project projects prompt property provider proxy public pull multiple allowed scanning spreadsheet preprint def defs quality question queue quota rate ' +
    'reaction readme recent record records reference region registry relation relationship ' +
    'relevant remote replica report repo repos repository repositories resource resources response ' +
    'result results revenue review reviews revision role room root route row rows rule rules ' +
    'runtime sale sample sandbox schema scope score screen script secret section security segment ' +
    'server service session sessions setting settings setup shared sheet shop signal site size ' +
    'skill sla slide slot snapshot snippet social source space span spec specification sprint sql ' +
    'stack staff stage star stargazer state statement statistics stats status step stock storage ' +
    'store story stream string structure style sub subject subscription suggestion suite summary ' +
    'support svg symbol system tab table tables tag tags target task tasks tax team teams template ' +
    'tenant term test tests text theme thread threads ticket time timeline title today token tokens ' +
    'tool tools top topic total trace traces traffic transaction transcript translation tree trend ' +
    'type types unit unread upcoming url usage user users value variable variables vector vendor ' +
    'version versions video vulnerability vulnerabilities warning warehouse watcher weather web ' +
    'webhook website week widget wiki window word workflow workflows workspace world year zone ' +
    'a an the my our about across after against any as before between down each per since that ' +
    'through to under until up using via when where which who within without',
);

/** `mcp__fs__writeFile` -> ['write', 'file'], without the server's own name in front. */
export function mcpOperation(tool: string): string[] {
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

export interface Look {
  verb: string;
  /** No word of the name is one that nobody here knows, which could be a verb. */
  sure: boolean;
}

const isKnown = (word: string): boolean =>
  /^(?:\d+|[a-z]|v\d+)$/.test(word) ||
  [word, word.replace(/s$/, ''), word.replace(/es$/, ''), word.replace(/ies$/, 'y')].some(form =>
    [LOOKED_AT, READING_VERBS, TRAILING_READS, AFTER_A_NOUN, VERBS_OR_NOUNS].some(known =>
      known.has(form),
    ),
  );

/**
 * What the name of an MCP tool says about a call that seems to look at
 * something, or undefined for one that is known to change or run something.
 */
export function mcpLook(tool: string): Look | undefined {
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
  return { verb: leads ? first : last, sure: operation.every(isKnown) };
}

/**
 * The verb that makes an MCP call a look at something, or undefined when the
 * name leaves open that it changes something. `get_deployment` deploys nothing.
 */
export function mcpReadingVerb(tool: string): string | undefined {
  const look = mcpLook(tool);
  return look?.sure ? look.verb : undefined;
}
