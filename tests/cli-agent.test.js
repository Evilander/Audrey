import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Audrey } from '../dist/src/index.js';
import { formatHostHookConfig } from '../dist/mcp-server/hooks.js';
import { DEFAULT_AGENT, formatMcpHostConfig } from '../dist/mcp-server/config.js';
import {
  codexRegistrationAgent,
  hookAgent,
  resolveCliAgent,
} from '../dist/mcp-server/cli-agent.js';

const CLI = resolve('dist/mcp-server/index.js');

let home;
let project;
let dataDir;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'audrey-cli-agent-'));
  project = join(home, 'project');
  dataDir = join(home, 'store');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, 'src'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

// A plain terminal: none of the variables a host or this test run exports.
function terminalEnv(overrides = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(?:AUDREY_|CLAUDE_CONFIG_DIR$|CLAUDE_PROJECT_DIR$|CODEX_HOME$)/.test(key),
    ),
  );
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    AUDREY_DATA_DIR: dataDir,
    AUDREY_EMBEDDING_PROVIDER: 'mock',
    ...overrides,
  };
}

function audreyCli(args, { cwd = project, input = '', env } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: terminalEnv(env),
    encoding: 'utf8',
    timeout: 20_000,
    input,
  });
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

function installHooks(host, path, agent) {
  writeJson(path, formatHostHookConfig(host, { runtimeArgs: ['--agent', agent] }));
}

function runHook(event, payload, { host = 'claude-code', agent = host } = {}) {
  const result = audreyCli(['hook', '--host', host, '--event', event, '--agent', agent], {
    input: JSON.stringify({
      hook_event_name: event,
      session_id: `${host}-session`,
      cwd: project,
      ...payload,
    }),
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

function failDeploy(options) {
  const call = {
    tool_name: 'Bash',
    tool_use_id: 'deploy-1',
    tool_input: { command: 'npm run deploy' },
  };
  runHook('PreToolUse', call, options);
  runHook('PostToolUseFailure', { ...call, error: 'Exit code 1: Prisma client missing' }, options);
}

describe('CLI commands answer from the namespace the hooks write to', () => {
  it('after a session with no AUDREY_AGENT in the terminal', async () => {
    writeFileSync(join(project, 'src', 'deploy.js'), '');
    runHook('UserPromptSubmit', {
      prompt: 'Remember that the deploy entry point is src/deploy.js in this repo.',
    });
    failDeploy();
    const store = new Audrey({
      dataDir,
      agent: 'claude-code',
      embedding: { provider: 'mock', dimensions: 64 },
    });
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO procedures (
           id, content, agent, state, trigger_conditions, evidence_episode_ids, success_count,
           failure_count, embedding_model, embedding_version, created_at, last_reinforced_at,
           retrieval_count, salience
         ) VALUES (?, ?, 'claude-code', 'active', '[]', '[]', 5, 0, 'mock', '1', ?, ?, 2, 0.7)`,
      )
      .run('01PROCEDURE', 'Generate the Prisma client before deploying.', now, now);
    await store.closeAsync();
    rmSync(join(project, 'src', 'deploy.js'));

    const ground = audreyCli(['ground']).stdout;
    expect(ground).toContain('Agent: claude-code');
    expect(ground).toContain('references a missing path: src/deploy.js');

    const greeting = audreyCli(['greeting']).stdout;
    expect(greeting).toContain('Agent: claude-code');
    expect(greeting).toContain('the deploy entry point is src/deploy.js');

    const guard = audreyCli(['guard', '--tool', 'Bash', 'npm run deploy']).stdout;
    expect(guard).toContain('Agent: claude-code');
    expect(guard).not.toContain('ALLOW');

    const promote = audreyCli(['promote', '--dry-run']).stdout;
    expect(promote).toContain('Agent: claude-code');
    expect(promote).toContain('Generate the Prisma client before deploying.');
  });

  it('from a subdirectory of the project', () => {
    failDeploy();
    const greeting = audreyCli(['greeting'], { cwd: join(project, 'src') }).stdout;
    expect(greeting).toContain('Agent: claude-code');
    expect(greeting).toContain('Prisma client missing');
  });

  it('records observed tools under the host agent and the current project', () => {
    failDeploy();
    const result = audreyCli(['observe-tool', '--event', 'PostToolUse', '--tool', 'Bash']);
    expect(result.status, result.stderr).toBe(0);
    const store = new Audrey({ dataDir, agent: 'claude-code', embedding: { provider: 'mock' } });
    try {
      const row = store.db
        .prepare('SELECT actor_agent, cwd FROM memory_events WHERE id = ?')
        .get(JSON.parse(result.stdout).id);
      expect(row.actor_agent).toBe('claude-code');
      expect(row.cwd.endsWith('project')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('lets guard-after finish a receipt after another agent has worked in the project', () => {
    failDeploy({ host: 'codex' });
    const before = audreyCli(['guard', '--json', '--tool', 'Bash', 'npm run lint']);
    const receipt = JSON.parse(before.stdout).receipt_id;
    failDeploy({ host: 'claude-code' });
    const after = audreyCli(['guard-after', '--receipt', receipt, '--outcome', 'succeeded']);
    expect(after.status, after.stderr).toBe(0);
    expect(JSON.parse(after.stdout).outcome).toBe('succeeded');
  });
});

describe('resolveCliAgent', () => {
  const resolveAgent = (options = {}) =>
    resolveCliAgent({
      dataDir,
      cwd: project,
      env: { CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex') },
      ...options,
    });
  const claudeUser = () => join(home, '.claude', 'settings.json');
  const codexUser = () => join(home, '.codex', 'hooks.json');

  it('uses AUDREY_AGENT before anything else', () => {
    installHooks('claude-code', claudeUser(), 'claude-code');
    expect(resolveAgent({ env: { AUDREY_AGENT: 'team-agent' } })).toEqual({
      agent: 'team-agent',
      others: [],
    });
  });

  it('uses the agent written into the installed hooks', () => {
    installHooks('claude-code', claudeUser(), 'team-agent');
    expect(resolveAgent().agent).toBe('team-agent');
  });

  it('prefers hooks installed for the project over the user ones', () => {
    installHooks('claude-code', claudeUser(), 'claude-code');
    installHooks('claude-code', join(project, '.claude', 'settings.json'), 'project-agent');
    expect(resolveAgent({ cwd: join(project, 'src') }).agent).toBe('project-agent');
  });

  it('reads the agent from a Codex hook command line', () => {
    installHooks('codex', codexUser(), 'codex');
    expect(resolveAgent().agent).toBe('codex');
  });

  it('with two hosts installed picks the one that last worked in the project', () => {
    installHooks('claude-code', claudeUser(), 'claude-code');
    installHooks('codex', codexUser(), 'codex');
    expect(resolveAgent()).toEqual({ agent: 'claude-code', others: [] });
    failDeploy({ host: 'claude-code' });
    failDeploy({ host: 'codex' });
    expect(resolveAgent()).toEqual({ agent: 'codex', others: ['claude-code'] });
    expect(audreyCli(['ground']).stdout).toContain('set AUDREY_AGENT=claude-code');
  });

  it('ignores rows that earlier CLI versions recorded under their own names', () => {
    failDeploy({ agent: 'claude-code' });
    failDeploy({ agent: 'guard' });
    expect(resolveAgent()).toEqual({ agent: 'claude-code', others: [] });
  });

  it('uses the MCP registration when a host has no hooks', () => {
    writeJson(join(home, '.claude.json'), formatMcpHostConfig('claude-code', {}));
    expect(audreyCli(['ground']).stdout).toContain('Agent: claude-code');
  });

  it('is the MCP server default when nothing is installed or recorded', () => {
    expect(resolveAgent()).toEqual({ agent: DEFAULT_AGENT, others: [] });
    writeJson(claudeUser(), '{ not json');
    expect(resolveAgent().agent).toBe(DEFAULT_AGENT);
  });

  it('falls back to the settings environment, then the host name, for hooks without --agent', () => {
    const settings = JSON.parse(formatHostHookConfig('claude-code'));
    expect(hookAgent('claude-code', settings)).toBe('claude-code');
    expect(hookAgent('claude-code', { ...settings, env: { AUDREY_AGENT: 'team' } })).toBe('team');
    expect(hookAgent('codex', settings)).toBeUndefined();
    expect(hookAgent('claude-code', { hooks: { Stop: [{ hooks: [{ command: 'x' }] }] } })).toBe(
      undefined,
    );
  });

  it('reads the agent from a Codex MCP table', () => {
    const table = formatMcpHostConfig('codex', {});
    expect(codexRegistrationAgent(`${table}\n\n[tui]\nx = 1\n`)).toBe('codex');
    expect(
      codexRegistrationAgent(
        '[mcp_servers.audrey-memory]\ncommand = "node"\n[mcp_servers.other.env]\nAUDREY_AGENT = "no"\n',
      ),
    ).toBe(DEFAULT_AGENT);
  });
});
