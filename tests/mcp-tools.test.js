import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const CLI = resolve('dist/mcp-server/index.js');

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'audrey-tools-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// What a connecting client is shown, from a server started the way a host would.
async function listTools(args = []) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('AUDREY_')),
  );
  const client = new Client({ name: 'audrey-test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, ...args],
      cwd: root,
      env: {
        ...env,
        HOME: root,
        USERPROFILE: root,
        AUDREY_DATA_DIR: join(root, 'store'),
        AUDREY_EMBEDDING_PROVIDER: 'mock',
        AUDREY_DISABLE_WARMUP: '1',
      },
      stderr: 'ignore',
    }),
  );
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

describe('MCP tool listing', () => {
  it('describes every registered tool', async () => {
    const tools = await listTools();

    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter(tool => !tool.description?.trim()).map(tool => tool.name)).toEqual([]);
    // A description pasted onto the wrong tool would leave two tools alike.
    expect(new Set(tools.map(tool => tool.description)).size).toBe(tools.length);
  });

  it('starts the same server for `audrey mcp`', async () => {
    const [named, bare] = [await listTools(['mcp']), await listTools()];

    expect(named.map(tool => tool.name)).toEqual(bare.map(tool => tool.name));
  });
});
