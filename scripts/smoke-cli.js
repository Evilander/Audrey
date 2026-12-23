#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'dist', 'mcp-server', 'index.js');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function fail(message, result) {
  console.error(`[audrey smoke] ${message}`);
  if (result) {
    if (result.stdout) console.error(`stdout:\n${result.stdout}`);
    if (result.stderr) console.error(`stderr:\n${result.stderr}`);
  }
  process.exit(1);
}

if (!existsSync(cli)) {
  fail(`missing built CLI at ${cli}; run npm run build first`);
}

function createTempRoot() {
  const candidates = [process.env.AUDREY_SMOKE_TMPDIR, tmpdir(), join(root, '.tmp')].filter(
    Boolean,
  );
  const failures = [];

  for (const candidate of candidates) {
    try {
      mkdirSync(candidate, { recursive: true });
      return mkdtempSync(join(candidate, 'audrey-smoke-'));
    } catch (error) {
      failures.push(`${candidate}: ${error.code ?? error.message}`);
    }
  }

  fail(`unable to create smoke temp directory (${failures.join('; ')})`);
}

const tempRoot = createTempRoot();
// The smoke must see what a new user's terminal sees, not the Audrey and host
// settings of the session that runs it.
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(?:AUDREY_|CLAUDE_CONFIG_DIR$|CLAUDE_PROJECT_DIR$)/.test(key),
    ),
  ),
  HOME: tempRoot,
  USERPROFILE: tempRoot,
  CODEX_HOME: join(tempRoot, 'codex'),
  AUDREY_DATA_DIR: join(tempRoot, 'store'),
  AUDREY_EMBEDDING_PROVIDER: 'mock',
  AUDREY_LLM_PROVIDER: 'mock',
};

function run(label, args, { cwd = root, input, statuses = [0], extraEnv = {} } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    timeout: 60_000,
    input,
  });
  if (result.error) {
    fail(`${label} failed to spawn: ${result.error.message}`, result);
  }
  if (!statuses.includes(result.status)) {
    fail(`${label} exited ${result.status}`, result);
  }
  return result.stdout;
}

const project = join(tempRoot, 'project');

// Packets are off unless a setting turns them on, so a check that reads one asks for them.
function hook(event, payload, cwd = project, packetMode = 'always') {
  const output = run(`hook ${event}`, ['hook', '--host', 'claude-code', '--event', event], {
    cwd,
    extraEnv: packetMode ? { AUDREY_PACKET_MODE: packetMode } : {},
    input: JSON.stringify({ hook_event_name: event, session_id: `smoke-${cwd}`, cwd, ...payload }),
  });
  return JSON.parse(output).hookSpecificOutput?.additionalContext ?? '';
}

// Client configs start the server with no command or with `mcp`. Both must
// come up and describe every tool they list.
async function checkServerStart() {
  for (const args of [[], ['mcp']]) {
    const label = ['audrey', ...args].join(' ');
    const client = new Client({ name: 'audrey-cli-smoke', version: '1.0.0' });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [cli, ...args],
          cwd: tempRoot,
          env: { ...env, AUDREY_DISABLE_WARMUP: '1' },
          stderr: 'ignore',
        }),
      );
      const { tools } = await client.listTools();
      const bare = tools.filter(tool => !tool.description).map(tool => tool.name);
      if (tools.length === 0 || bare.length > 0) {
        fail(`${label} listed ${tools.length} tools, without a description: ${bare.join(', ')}`);
      }
    } catch (error) {
      fail(`${label} did not start the MCP server: ${error.message}`);
    } finally {
      await client.close();
    }
  }
}

// A memory the agent saves must come back in that project's next prompt, and
// the CLI must answer from the same memory the hooks wrote.
async function checkProjectMemory() {
  const other = join(tempRoot, 'other');
  const script = join(project, 'src', 'deploy.js');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, 'src'));
  mkdirSync(join(other, '.git'), { recursive: true });
  writeFileSync(script, '');

  const content = 'Deploys start from src/deploy.js after the smoke-marker check.';
  const client = new Client({ name: 'audrey-cli-smoke', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli],
      cwd: project,
      env: { ...env, AUDREY_AGENT: 'claude-code', AUDREY_DISABLE_WARMUP: '1' },
      stderr: 'ignore',
    }),
  );
  try {
    const saved = await client.callTool({
      name: 'memory_encode',
      arguments: { content, source: 'direct-observation', wait_for_consolidation: true },
    });
    if (saved.isError) fail(`memory_encode failed: ${JSON.stringify(saved.content)}`);
  } finally {
    await client.close();
  }

  if (!hook('UserPromptSubmit', { prompt: content }).includes('smoke-marker')) {
    fail('a memory saved over MCP was not injected in its own project');
  }
  if (hook('UserPromptSubmit', { prompt: content }, project, null) !== '') {
    fail('the prompt hook added context although no setting asked for packets');
  }
  if (hook('UserPromptSubmit', { prompt: content }, other).includes('smoke-marker')) {
    fail('a memory saved over MCP was injected in another project');
  }

  const deploy = {
    tool_name: 'Bash',
    tool_use_id: 'smoke-deploy',
    tool_input: { command: 'npm run deploy' },
  };
  hook('PreToolUse', deploy);
  hook('PostToolUseFailure', { ...deploy, error: 'Exit code 1: smoke-failure' });
  unlinkSync(script);

  const expected = [
    ['ground', ['ground'], /references a missing path: src\/deploy\.js/],
    ['greeting', ['greeting'], /smoke-marker/],
    ['guard', ['guard', '--tool', 'Bash', 'npm run deploy'], /Audrey Guard: (?:WARN|BLOCKED)/],
    ['promote', ['promote', '--dry-run'], /candidates? for target/],
  ];
  for (const [label, args, pattern] of expected) {
    // guard exits 2 when it blocks.
    const stdout = run(label, args, { cwd: project, statuses: label === 'guard' ? [0, 2] : [0] });
    if (!stdout.includes('Agent: claude-code') || !pattern.test(stdout)) {
      fail(`${label} did not answer from the hooks' memory`, { stdout, stderr: '' });
    }
  }
}

try {
  const version = run('--version', ['--version']).trim();
  if (version !== `audrey ${pkg.version}`) {
    fail(`version mismatch: expected audrey ${pkg.version}, got ${version}`);
  }

  const doctor = JSON.parse(run('doctor --json', ['doctor', '--json']));
  if (doctor.version !== pkg.version || doctor.ok !== true) {
    fail(
      `doctor --json returned unexpected release status: ${JSON.stringify({
        version: doctor.version,
        ok: doctor.ok,
      })}`,
    );
  }

  const demo = run('demo', ['demo']);
  if (!demo.includes('Audrey 60-second memory demo') || !demo.includes('Recall proof:')) {
    fail('demo output did not include expected proof markers', { stdout: demo, stderr: '' });
  }

  await checkServerStart();
  await checkProjectMemory();

  console.log(`[audrey smoke] CLI smoke checks passed for ${pkg.version}`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
