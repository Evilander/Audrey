import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';
import { createApp } from '../dist/src/routes.js';
import { projectNamespace } from '../dist/src/project.js';
import {
  buildMemoryEncodeHandler,
  buildMemoryPreflightHandler,
  buildMemoryReflexesHandler,
} from '../dist/mcp-server/index.js';
import { REFLECTED, reflectionEnv } from './setup/reflection-llm.js';

const CLI = resolve('dist/mcp-server/index.js');

let root;
let projectA;
let projectB;

function project(name) {
  const directory = join(root, name);
  mkdirSync(join(directory, '.git'), { recursive: true });
  return directory;
}

beforeEach(() => {
  // Packets are opt-in; these tests read them to see where a memory reaches.
  vi.stubEnv('AUDREY_PACKET_MODE', 'always');
  root = mkdtempSync(join(tmpdir(), 'audrey-reach-'));
  projectA = project('project-a');
  projectB = project('project-b');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

// A host starts the server with its own settings, not the developer's.
function hostEnv(overrides = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('AUDREY_') && key !== 'CLAUDE_PROJECT_DIR',
    ),
  );
  return {
    ...env,
    HOME: root,
    USERPROFILE: root,
    AUDREY_DATA_DIR: join(root, 'store'),
    AUDREY_AGENT: 'claude-code',
    AUDREY_EMBEDDING_PROVIDER: 'mock',
    AUDREY_DISABLE_WARMUP: '1',
    AUDREY_PACKET_MODE: 'always',
    ...overrides,
  };
}

async function callOverMcp(calls, { cwd = projectA, env = {} } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI],
    cwd,
    env: hostEnv(env),
    stderr: 'ignore',
  });
  const client = new Client({ name: 'reach-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const results = [];
    for (const [name, args] of calls) {
      const result = await client.callTool({
        name,
        arguments: typeof args === 'function' ? args(results) : args,
      });
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      results.push(JSON.parse(result.content[0].text));
    }
    return results;
  } finally {
    await client.close();
  }
}

async function saveOverMcp(args, options) {
  return (await callOverMcp([['memory_encode', args]], options))[0];
}

function contextFromHook(event, cwd, payload) {
  const result = spawnSync(
    process.execPath,
    [CLI, 'hook', '--host', 'claude-code', '--event', event],
    {
      cwd,
      env: hostEnv(),
      encoding: 'utf8',
      timeout: 20_000,
      input: JSON.stringify({
        hook_event_name: event,
        session_id: `session-${cwd}`,
        cwd,
        ...payload,
      }),
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '';
}

const packetFromHook = (prompt, cwd) => contextFromHook('UserPromptSubmit', cwd, { prompt });

const NOTE = REFLECTED;

describe('a memory saved over MCP belongs to the project it was saved in', () => {
  it('is injected in its own project at the default scope and nowhere else', async () => {
    const saved = await saveOverMcp({ content: NOTE, source: 'direct-observation' });
    expect(saved.reach).toBe('project');
    expect(packetFromHook(NOTE, projectA)).toContain('pnpm db:migrate:staging');
    expect(packetFromHook(NOTE, projectB)).not.toContain('pnpm db:migrate:staging');
  });

  it('takes the project from the host when the server runs in another directory', async () => {
    await saveOverMcp(
      { content: NOTE, source: 'direct-observation' },
      { cwd: root, env: { CLAUDE_PROJECT_DIR: projectA } },
    );
    expect(packetFromHook(NOTE, projectA)).toContain('pnpm db:migrate:staging');
  });

  it('is not made global by a tag or a context key', async () => {
    const saved = await saveOverMcp({
      content: NOTE,
      source: 'told-by-user',
      tags: ['preference', 'Global-Preference'],
      context: { autopilotScope: 'global' },
    });
    expect(saved.reach).toBe('project');
    expect(saved.notice).toContain('AUDREY_ENABLE_ADMIN_TOOLS=1');
    expect(packetFromHook(NOTE, projectA)).toContain('pnpm db:migrate:staging');
    expect(packetFromHook(NOTE, projectB)).not.toContain('pnpm db:migrate:staging');
  });

  it('can be global once the operator has enabled admin tools', async () => {
    const saved = await saveOverMcp(
      { content: NOTE, source: 'told-by-user', tags: ['global-preference'] },
      { env: { AUDREY_ENABLE_ADMIN_TOOLS: '1' } },
    );
    expect(saved.reach).toBe('global');
    expect(saved.notice).toBeUndefined();
    expect(packetFromHook(NOTE, projectB)).toContain('pnpm db:migrate:staging');
  });
});

// Claude Code can start a server outside the project it names.
const elsewhere = () => ({ cwd: root, env: { CLAUDE_PROJECT_DIR: projectA } });

describe('the other MCP tools use the project the server was started for', () => {
  it('saves reflected memories there', async () => {
    const { cwd, env } = elsewhere();
    const [reflected] = await callOverMcp(
      [['memory_reflect', { turns: [{ role: 'user', content: 'hello' }] }]],
      { cwd, env: { ...env, ...reflectionEnv } },
    );
    expect(reflected.encoded).toBe(1);
    expect(packetFromHook(NOTE, projectA)).toContain('pnpm db:migrate:staging');
    expect(packetFromHook(NOTE, projectB)).not.toContain('pnpm db:migrate:staging');
  });

  it('checks claims there', async () => {
    const script = join(projectA, 'deploy.js');
    writeFileSync(script, '');
    await saveOverMcp(
      { content: 'Deploys start from ./deploy.js here.', source: 'direct-observation' },
      elsewhere(),
    );
    rmSync(script);
    const [report] = await callOverMcp([['memory_ground', {}]], elsewhere());
    expect(report).toMatchObject({ checked: 1, broken: 1 });
  });

  it('records failures there', async () => {
    await callOverMcp(
      [
        ['memory_observe_tool', { event: 'PostToolUse', tool: 'Deploy', outcome: 'failed' }],
        ['memory_guard_before', { action: 'npm run release', tool: 'Bash' }],
        [
          'memory_guard_after',
          ([, { receipt_id }]) => ({
            receipt_id,
            outcome: 'failed',
            error_summary: 'registry token missing',
          }),
        ],
      ],
      elsewhere(),
    );
    const store = new Audrey({ dataDir: join(root, 'store'), agent: 'claude-code' });
    try {
      expect(store.listEvents().map(event => event.cwd)).toEqual([projectA, projectA, projectA]);
    } finally {
      await store.closeAsync();
    }
    expect(contextFromHook('SessionStart', projectA)).toContain('registry token missing');
    expect(contextFromHook('SessionStart', projectB)).not.toContain('registry token missing');
  });
});

describe('caller-supplied memories', () => {
  let audrey;

  beforeEach(() => {
    audrey = new Audrey({
      dataDir: join(root, 'store'),
      agent: 'claude-code',
      embedding: { provider: 'mock', dimensions: 64 },
    });
  });

  afterEach(async () => {
    await audrey.closeAsync();
  });

  function storedRow(id) {
    const row = audrey.db.prepare('SELECT context, tags FROM episodes WHERE id = ?').get(id);
    return { context: JSON.parse(row.context), tags: JSON.parse(row.tags ?? 'null') };
  }

  async function packet(cwd, prompt = NOTE) {
    const result = await runAutopilotHook(
      audrey,
      { hook_event_name: 'UserPromptSubmit', session_id: `session-${cwd}`, cwd, prompt },
      { host: 'claude-code' },
    );
    return result.output.hookSpecificOutput?.additionalContext ?? '';
  }

  async function encodeOverMcp(args, options) {
    const handler = buildMemoryEncodeHandler(audrey, false, { projectDir: projectA, ...options });
    const response = await handler({ content: NOTE, source: 'direct-observation', ...args });
    expect(response.isError, response.content[0].text).toBeFalsy();
    return JSON.parse(response.content[0].text);
  }

  async function encodeOverHttp(body, options = {}) {
    const app = createApp(audrey, { projectDir: projectA, ...options });
    const response = await app.request('/v1/encode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: NOTE, source: 'direct-observation', ...body }),
    });
    return { status: response.status, body: await response.json() };
  }

  it('stamps the project and directory a client did not mention', async () => {
    const { id } = await encodeOverMcp({ context: { task: 'billing' } });
    expect(storedRow(id).context).toEqual({
      task: 'billing',
      cwd: projectA,
      projectNamespace: projectNamespace(projectA),
    });
  });

  it('keeps a memory in the project the client named', async () => {
    const { id } = await encodeOverMcp({ context: { cwd: projectB } });
    expect(storedRow(id).context.projectNamespace).toBe(projectNamespace(projectB));
    expect(await packet(projectB)).toContain('pnpm db:migrate:staging');
    expect(await packet(projectA)).not.toContain('pnpm db:migrate:staging');
  });

  it('accepts a project namespace and replaces a malformed one', async () => {
    const named = await encodeOverMcp({
      context: { projectNamespace: projectNamespace(projectB) },
    });
    expect(storedRow(named.id).context).toEqual({ projectNamespace: projectNamespace(projectB) });
    const malformed = await encodeOverMcp({ context: { projectNamespace: '*' } });
    expect(storedRow(malformed.id).context.projectNamespace).toBe(projectNamespace(projectA));
  });

  it('resolves a relative directory against the server project', async () => {
    const { id } = await encodeOverMcp({ context: { cwd: '.' } });
    expect(storedRow(id).context.cwd).toBe(projectA);
    expect(await packet(projectB)).not.toContain('pnpm db:migrate:staging');
  });

  it('leaves a memory without a project when the server was started at the filesystem root', async () => {
    const saved = await encodeOverMcp({}, { projectDir: resolve('/') });
    expect(saved.reach).toBe('unscoped');
    expect(storedRow(saved.id).context).toEqual({});
  });

  it('reads ~ in a directory as the home directory', async () => {
    const { id, cwd } = await encodeOverMcp({ context: { cwd: '~/other' } });
    expect(cwd).toBe(join(homedir(), 'other'));
    expect(storedRow(id).context.projectNamespace).toBe(projectNamespace(join(homedir(), 'other')));
    const saved = await encodeOverHttp({ cwd: '~' });
    expect(saved.body.cwd).toBe(homedir());
  });

  it('answers with the directory it filed the memory under', async () => {
    expect((await encodeOverMcp({})).cwd).toBe(projectA);
    expect((await encodeOverHttp({})).body.cwd).toBe(projectA);
    expect((await encodeOverHttp({ cwd: projectB })).body.cwd).toBe(projectB);
    expect((await encodeOverMcp({}, { projectDir: resolve('/') })).cwd).toBeUndefined();
  });

  it('applies the same rules to POST /v1/encode', async () => {
    const saved = await encodeOverHttp({
      tags: ['deploy', 'global-preference'],
      context: { autopilotScope: 'global', task: 'billing' },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.reach).toBe('project');
    expect(saved.body.notice).toContain('AUDREY_ENABLE_ADMIN_TOOLS=1');
    expect(storedRow(saved.body.id)).toEqual({
      tags: ['deploy'],
      context: {
        task: 'billing',
        cwd: projectA,
        projectNamespace: projectNamespace(projectA),
      },
    });
    expect(await packet(projectA)).toContain('pnpm db:migrate:staging');
    expect(await packet(projectB)).not.toContain('pnpm db:migrate:staging');
  });

  it('accepts cwd in the body of POST /v1/encode', async () => {
    const saved = await encodeOverHttp({ cwd: projectB });
    expect(storedRow(saved.body.id).context.projectNamespace).toBe(projectNamespace(projectB));
    expect((await encodeOverHttp({ cwd: 7 })).status).toBe(400);
  });

  it('lets an admin-enabled sidecar store a global memory', async () => {
    const saved = await encodeOverHttp(
      { tags: ['global-preference'] },
      { adminToolsEnabled: true },
    );
    expect(saved.body.reach).toBe('global');
    expect(await packet(projectB)).toContain('pnpm db:migrate:staging');
  });

  it('still rejects malformed tags', async () => {
    expect((await encodeOverHttp({ tags: 'global-preference' })).status).toBe(400);
    expect((await encodeOverHttp({ tags: [1] })).status).toBe(400);
  });

  async function post(path, body, options = {}) {
    const app = createApp(audrey, { projectDir: projectA, ...options });
    const response = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  function reflectOverHttp(body) {
    audrey.llmProvider = {
      modelName: 'test',
      complete: async () => ({
        content: JSON.stringify({
          memories: [
            { content: NOTE, source: 'told-by-user', tags: ['deploy', 'global-preference'] },
          ],
        }),
      }),
    };
    return post(
      '/v1/reflect',
      { turns: [{ role: 'user', content: 'hello' }], ...body },
      { adminToolsEnabled: true },
    );
  }

  it('scopes reflected memories to a project and never lets the model make one global', async () => {
    expect((await reflectOverHttp()).body.memories[0].tags).toEqual(['deploy']);
    expect(await packet(projectA)).toContain('pnpm db:migrate:staging');
    expect(await packet(projectB)).not.toContain('pnpm db:migrate:staging');
  });

  it('accepts cwd in the body of POST /v1/reflect', async () => {
    expect((await reflectOverHttp({ cwd: projectB })).body.encoded).toBe(1);
    expect(await packet(projectB)).toContain('pnpm db:migrate:staging');
    expect(await packet(projectA)).not.toContain('pnpm db:migrate:staging');
  });

  it.each(['/v1/preflight', '/v1/reflexes', '/v1/guard/before'])(
    'records the directory of a check made over %s',
    async path => {
      const check = { action: 'npm run deploy', tool: 'Bash', record_event: true };
      expect((await post(path, check)).status).toBe(200);
      expect((await post(path, { ...check, cwd: projectB })).status).toBe(200);
      expect((await post(path, { ...check, cwd: 7 })).status).toBe(400);
      expect(
        audrey
          .listEvents()
          .map(event => event.cwd)
          .sort(),
      ).toEqual([projectA, projectB]);
    },
  );

  it.each([buildMemoryPreflightHandler, buildMemoryReflexesHandler])(
    'records the directory of a check made through %o',
    async build => {
      const handler = build(audrey, { projectDir: projectA });
      const check = { action: 'npm run deploy', tool: 'Bash', record_event: true };
      expect((await handler(check)).isError).toBeFalsy();
      expect((await handler({ ...check, cwd: projectB })).isError).toBeFalsy();
      expect(
        audrey
          .listEvents()
          .map(event => event.cwd)
          .sort(),
      ).toEqual([projectA, projectB]);
    },
  );

  it('records no directory for a server started at the filesystem root', async () => {
    const check = { action: 'npm run deploy', tool: 'Bash' };
    await post('/v1/guard/before', check, { projectDir: resolve('/') });
    expect(audrey.listEvents()[0].cwd).toBeNull();
  });

  it("keeps the user's own typed preference global", async () => {
    const prompt = 'I prefer short commit messages.';
    await runAutopilotHook(
      audrey,
      { hook_event_name: 'UserPromptSubmit', session_id: 'typed', cwd: projectA, prompt },
      { host: 'claude-code' },
    );
    expect(await packet(projectB, 'short commit messages')).toContain('short commit messages');
  });
});
