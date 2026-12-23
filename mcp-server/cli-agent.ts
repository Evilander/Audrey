/**
 * Which agent's memory a CLI command reads and writes.
 *
 * Memory belongs to the agent that recorded it. The hooks and the MCP server
 * are told their agent name when they are installed, but a terminal is not, so
 * a command that makes up a name of its own answers from a namespace nobody
 * writes to: no broken claims, no prior failures, nothing to promote.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkoutRoot, namespaceMatcher, projectNamespace } from '../src/project.js';
import Database from '../src/sqlite.js';
import { DEFAULT_AGENT, SERVER_NAME } from './config.js';
import { defaultHostHookPath, type HookHost, type HookScope } from './hooks.js';

type JsonRecord = Record<string, unknown>;

const HOSTS: readonly HookHost[] = ['claude-code', 'codex'];
// Most specific first, the order in which a host lets one scope override another.
const SCOPES: readonly HookScope[] = ['local', 'project', 'user'];

// Names the CLI recorded under before it resolved the host's agent. They mark
// an earlier CLI run, not a host at work in the project.
const FORMER_CLI_AGENTS: ReadonlySet<string> = new Set(['guard', 'observe-tool', 'reflect']);

const CONTROL_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

// Events carry no index on their directory. Reading the newest ones in pages
// finds a project in use at once and keeps a large store off the slow path.
const EVENT_PAGE_SIZE = 10_000;
const EVENT_PAGES = 10;

type AgentLookup = (host: HookHost, scope: HookScope, projectDir: string) => string | undefined;

export interface CliAgent {
  agent: string;
  /** Other installed agents that have also recorded memory for this project. */
  others: string[];
}

export interface CliAgentOptions {
  dataDir: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Agent named in a host's MCP registration, used when it has no hooks. */
  registeredAgent?: AgentLookup;
}

/** The agent each host uses for a directory, from the most specific scope that names one. */
function agentPerHost(cwd: string, lookup: AgentLookup): string[] {
  const directories = [...new Set([cwd, checkoutRoot(cwd)])];
  return HOSTS.flatMap(host => {
    for (const scope of SCOPES) {
      if (host === 'codex' && scope === 'local') continue;
      for (const projectDir of scope === 'user' ? [cwd] : directories) {
        const agent = lookup(host, scope, projectDir);
        if (agent) return [agent];
      }
    }
    return [];
  });
}

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function handlerArguments(value: unknown): string[] {
  const handler = asRecord(value);
  const command = typeof handler.command === 'string' ? handler.command : '';
  const args = asList(handler.args).filter((item): item is string => typeof item === 'string');
  if (args.length > 0) return [command, ...args];
  return Array.from(command.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g), match =>
    String(match[1] ?? match[2] ?? match[3]),
  );
}

function optionValue(args: string[], flag: string): string | undefined {
  const index = args.findIndex(arg => arg === flag || arg.startsWith(`${flag}=`));
  if (index < 0) return undefined;
  const value = args[index] === flag ? args[index + 1] : args[index]!.slice(flag.length + 1);
  return value?.trim() || undefined;
}

/** The agent a host's Audrey hooks run as, resolved the way `audrey hook` resolves it. */
export function hookAgent(host: HookHost, settings: unknown): string | undefined {
  const { hooks, env } = asRecord(settings);
  for (const handler of Object.values(asRecord(hooks))
    .flatMap(asList)
    .flatMap(group => asList(asRecord(group).hooks))) {
    const args = handlerArguments(handler);
    if (!args.includes('hook') || optionValue(args, '--host') !== host) continue;
    const ambient = asRecord(env)['AUDREY_AGENT'];
    return (
      optionValue(args, '--agent') ?? (typeof ambient === 'string' && ambient ? ambient : host)
    );
  }
  return undefined;
}

function readHookAgent(host: HookHost, path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return hookAgent(host, JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    // A settings file the host cannot parse installs no hooks either.
    return undefined;
  }
}

/**
 * Agents with memory or activity in the project containing cwd, most recent
 * first. An HTTP client picks its own name, so one that would break up or
 * recolour the line it is printed on is not taken for an agent.
 */
export function agentsSeenInProject(dataDir: string, cwd: string): string[] {
  const path = join(dataDir, 'audrey.db');
  if (!existsSync(path)) return [];
  const latest = new Map<string, string>();
  const note = (agent: string, at: string): void => {
    if (FORMER_CLI_AGENTS.has(agent) || CONTROL_CHARACTER.test(agent)) return;
    if (at > (latest.get(agent) ?? '')) latest.set(agent, at);
  };
  const db = new Database(path, { readonly: true });
  try {
    const inProject = namespaceMatcher(cwd);
    const eventsBefore = db.prepare(
      `SELECT actor_agent, cwd, created_at FROM memory_events
       WHERE created_at < ? ORDER BY created_at DESC LIMIT ${EVENT_PAGE_SIZE}`,
    );
    let before = '9999';
    for (let page = 0; page < EVENT_PAGES && latest.size === 0; page += 1) {
      const events = eventsBefore.all(before) as Array<{
        actor_agent: string | null;
        cwd: string | null;
        created_at: string;
      }>;
      for (const { actor_agent, cwd: eventCwd, created_at } of events) {
        if (actor_agent && eventCwd && inProject(eventCwd)) note(actor_agent, created_at);
      }
      if (events.length < EVENT_PAGE_SIZE) break;
      before = events.at(-1)!.created_at;
    }
    const episodes = db
      .prepare(
        `SELECT agent, MAX(created_at) AS at FROM episodes
         WHERE json_extract(CASE WHEN json_valid(context) THEN context ELSE '{}' END,
                            '$.projectNamespace') = ?
         GROUP BY agent`,
      )
      .all(projectNamespace(cwd)) as Array<{ agent: string; at: string }>;
    for (const row of episodes) note(row.agent, row.at);
  } catch (error) {
    if (!(error instanceof Error && error.message.includes('no such table'))) throw error;
  } finally {
    db.close();
  }
  return [...latest].sort(([, a], [, b]) => b.localeCompare(a)).map(([agent]) => agent);
}

/**
 * AUDREY_AGENT wins, as it does for the hooks and the MCP server. Otherwise
 * the agent comes from the hosts installed for this directory. With two hosts
 * installed, or none, it is the one that last worked in the project.
 */
export function resolveCliAgent(options: CliAgentOptions): CliAgent {
  const { dataDir, cwd = process.cwd(), env = process.env } = options;
  const explicit = env['AUDREY_AGENT'];
  if (explicit) return { agent: explicit, others: [] };

  const hooked = agentPerHost(cwd, (host, scope, projectDir) =>
    readHookAgent(host, defaultHostHookPath({ host, scope, projectDir, env })),
  );
  const registered = options.registeredAgent ? agentPerHost(cwd, options.registeredAgent) : [];
  const installed = [...new Set([...hooked, ...registered])];
  if (installed.length === 1) return { agent: installed[0]!, others: [] };
  const seen = agentsSeenInProject(dataDir, cwd).filter(
    agent => installed.length === 0 || installed.includes(agent),
  );
  const agent = seen[0] ?? installed[0] ?? DEFAULT_AGENT;
  return { agent, others: seen.filter(name => name !== agent) };
}

/** Agent named by an MCP server entry in Claude Code's JSON configuration. */
export function claudeRegistrationAgent(entry: unknown): string {
  const agent = asRecord(asRecord(entry).env)['AUDREY_AGENT'];
  return typeof agent === 'string' && agent ? agent : DEFAULT_AGENT;
}

/** Agent named by the Audrey server table in Codex's config.toml. */
export function codexRegistrationAgent(source: string): string {
  const table = new RegExp(
    `^\\s*\\[mcp_servers\\.["']?${SERVER_NAME}["']?(?:\\.env)?\\]([\\s\\S]*?)(?=^\\s*\\[|(?![\\s\\S]))`,
    'gm',
  );
  for (const [, body] of source.replace(/^[ \t]*#.*$/gm, '').matchAll(table)) {
    const agent = body?.match(/\bAUDREY_AGENT["']?\s*=\s*["']([^"']+)["']/)?.[1];
    if (agent) return agent;
  }
  return DEFAULT_AGENT;
}
