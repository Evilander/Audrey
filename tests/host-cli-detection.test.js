import { describe, expect, it } from 'vitest';
import { resolveCliInvocation } from '../dist/mcp-server/index.js';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const PREFIX = 'C:\\Users\\dev\\AppData\\Roaming\\npm';
const CLAUDE = `${PREFIX}\\node_modules\\@anthropic-ai\\claude-code`;
const CODEX = `${PREFIX}\\node_modules\\@openai\\codex`;

// A Windows machine: what where.exe prints, and the files on disk by path.
function windows(where, files = {}) {
  return {
    platform: 'win32',
    nodePath: NODE,
    where: () => {
      if (where.length === 0)
        throw new Error('INFO: Could not find files for the given pattern(s).');
      return `${where.join('\r\n')}\r\n`;
    },
    exists: path => Object.hasOwn(files, path),
    readText: path => {
      if (files[path] instanceof Error) throw files[path];
      return files[path];
    },
    readStart: (path, length) => files[path].slice(0, length),
  };
}

// A Windows executable starts with these two letters.
const EXE = 'MZ\x90\x00';

const npmShims = name => [`${PREFIX}\\${name}`, `${PREFIX}\\${name}.cmd`];

describe('host CLI detection on Windows', () => {
  it('runs the native binary the Claude Code package declares', () => {
    const probe = windows(npmShims('claude'), {
      [`${CLAUDE}\\package.json`]: JSON.stringify({ bin: { claude: 'bin/claude.exe' } }),
      [`${CLAUDE}\\bin\\claude.exe`]: EXE,
    });
    expect(resolveCliInvocation('claude', probe)).toEqual({
      command: `${CLAUDE}\\bin\\claude.exe`,
      argsPrefix: [],
    });
  });

  it('runs a declared script through Node', () => {
    const probe = windows(npmShims('codex'), {
      [`${CODEX}\\package.json`]: JSON.stringify({ bin: { codex: 'bin/codex.js' } }),
      [`${CODEX}\\bin\\codex.js`]: '',
    });
    expect(resolveCliInvocation('codex', probe)).toEqual({
      command: NODE,
      argsPrefix: [`${CODEX}\\bin\\codex.js`],
    });
  });

  it('accepts a bin field that is a plain string', () => {
    const probe = windows(npmShims('claude'), {
      [`${CLAUDE}\\package.json`]: JSON.stringify({ bin: 'start.js' }),
      [`${CLAUDE}\\start.js`]: '',
    });
    expect(resolveCliInvocation('claude', probe).argsPrefix).toEqual([`${CLAUDE}\\start.js`]);
  });

  it('prefers a native executable on PATH', () => {
    const native = 'C:\\Users\\dev\\.local\\bin\\claude.exe';
    const probe = windows([...npmShims('claude'), native], {
      [`${CLAUDE}\\package.json`]: JSON.stringify({ bin: { claude: 'bin/claude.exe' } }),
      [`${CLAUDE}\\bin\\claude.exe`]: EXE,
    });
    expect(resolveCliInvocation('claude', probe)).toEqual({ command: native, argsPrefix: [] });
  });

  // npm can skip install scripts, and until Claude Code's has run its .exe is
  // a text file that says so. The package ships a script for that case.
  it('runs the wrapper script while the declared executable is a placeholder', () => {
    const files = {
      [`${CLAUDE}\\package.json`]: JSON.stringify({ bin: { claude: 'bin/claude.exe' } }),
      [`${CLAUDE}\\bin\\claude.exe`]: 'echo "Error: claude native binary not installed." >&2',
    };
    expect(resolveCliInvocation('claude', windows(npmShims('claude'), files))).toBeNull();
    files[`${CLAUDE}\\cli-wrapper.cjs`] = '';
    expect(resolveCliInvocation('claude', windows(npmShims('claude'), files))).toEqual({
      command: NODE,
      argsPrefix: [`${CLAUDE}\\cli-wrapper.cjs`],
    });
  });

  it.each([
    ['is missing', {}],
    ['is not JSON', { [`${CLAUDE}\\package.json`]: '{' }],
    ['declares no bin', { [`${CLAUDE}\\package.json`]: '{"name":"x"}' }],
    [
      'names a missing file',
      { [`${CLAUDE}\\package.json`]: '{"bin":{"claude":"bin/claude.exe"}}' },
    ],
    ['cannot be read', { [`${CLAUDE}\\package.json`]: new Error('EACCES') }],
  ])('falls back to the older script name when the manifest %s', (_label, manifest) => {
    const probe = windows(npmShims('claude'), { ...manifest, [`${CLAUDE}\\cli.js`]: '' });
    expect(resolveCliInvocation('claude', probe)).toEqual({
      command: NODE,
      argsPrefix: [`${CLAUDE}\\cli.js`],
    });
  });

  it('reports no CLI when nothing on PATH leads to an entrypoint', () => {
    expect(resolveCliInvocation('claude', windows([]))).toBeNull();
    expect(resolveCliInvocation('claude', windows(npmShims('claude')))).toBeNull();
  });

  it('uses the bare command name on other platforms', () => {
    const probe = { ...windows([]), platform: 'darwin' };
    expect(resolveCliInvocation('claude', probe)).toEqual({ command: 'claude', argsPrefix: [] });
  });
});
