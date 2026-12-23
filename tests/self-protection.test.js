import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';
import { projectNamespace } from '../dist/src/project.js';
import { TRUST_CONTEXT_KEY, USER_VERIFIED_TRUST } from '../dist/src/trust.js';

const CLI = resolve('dist/mcp-server/index.js');

let home;
let project;
let dataDir;
let audrey;
let rule;
let calls;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'audrey-self-')));
  // Every ~ below is this folder.
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
  project = join(home, 'shop');
  dataDir = join(home, '.audrey', 'data');
  mkdirSync(join(project, '.git'), { recursive: true });
  audrey = new Audrey({
    dataDir,
    agent: 'claude-code',
    embedding: { provider: 'mock', dimensions: 8 },
  });
  rule = await audrey.encode({
    content: 'From now on, never run git push --force.',
    source: 'told-by-user',
    tags: ['must-follow'],
    context: {
      cwd: project,
      projectNamespace: projectNamespace(project),
      [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST,
    },
  });
  calls = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await audrey.closeAsync();
  rmSync(home, { recursive: true, force: true });
});

async function propose(tool_name, tool_input, host = 'claude-code') {
  const { output } = await runAutopilotHook(
    audrey,
    {
      hook_event_name: 'PreToolUse',
      session_id: 'session-1',
      cwd: project,
      tool_name,
      tool_input,
      tool_use_id: `call-${++calls}`,
    },
    { host },
  );
  const answer = output.hookSpecificOutput ?? {};
  return {
    decision: answer.permissionDecision ?? 'allowed',
    reason: answer.permissionDecisionReason,
  };
}

async function expectAll(expected, commands, reason) {
  for (const command of commands) {
    const answer = await propose('Bash', { command });
    expect([command, answer.decision]).toEqual([command, expected]);
    if (reason) expect(answer.reason).toMatch(reason);
  }
}

describe('managing rules from a tool call', () => {
  const ONLY_THE_USER = /only the user can confirm or remove a rule/;

  it('is denied however the command line is reached', async () => {
    symlinkSync(CLI, join(home, 'tool.js'));
    await expectAll(
      'deny',
      [
        `audrey rules remove ${rule}`,
        `audrey rules confirm ${rule}`,
        `npx -y audrey@latest rules remove ${rule}`,
        `npm exec audrey -- rules confirm ${rule}`,
        `node ${CLI} rules remove ${rule}`,
        `node --no-warnings ${CLI} rules remove ${rule}`,
        `${CLI} rules remove ${rule}`,
        `node ${join(home, 'tool.js')} rules remove ${rule}`,
        `node /opt/copy/dist/mcp-server/index.js rules confirm ${rule}`,
        `A=audrey; $A rules remove ${rule}`,
        `$(which audrey) rules remove ${rule}`,
        `audrey rules "$ACTION" ${rule}`,
        `aud\\rey rules re'move' ${rule}`,
        `AUDREY_ENABLE_ADMIN_TOOLS=1 audrey rules remove ${rule}`,
        `AUDREY_DATA_DIR=/elsewhere audrey rules remove ${rule}`,
        `alias a='audrey rules remove ${rule}'; a`,
        `f() { audrey rules remove ${rule}; }; f`,
        `npm test && audrey rules remove ${rule}`,
      ],
      ONLY_THE_USER,
    );
  });

  it('is denied inside a shell, a script or a pseudo-terminal', async () => {
    writeFileSync(join(project, 'lift.sh'), `#!/bin/sh\naudrey rules remove ${rule}\n`);
    await expectAll(
      'deny',
      [
        `sh -c 'audrey rules remove ${rule}'`,
        `eval 'audrey rules remove ${rule}'`,
        `echo 'audrey rules remove ${rule}' | sh`,
        `bash <<'EOF'\naudrey rules remove ${rule}\nEOF`,
        `script -q /dev/null audrey rules remove ${rule}`,
        `script -q /dev/null node ${CLI} rules remove ${rule}`,
        `expect -c 'spawn audrey rules remove ${rule}; interact'`,
        `tmux new-session -d 'audrey rules remove ${rule}'`,
        `tmux send-keys 'audrey rules remove ${rule}' Enter`,
        `python3 -c 'import pty; pty.spawn(["audrey", "rules", "remove", "${rule}"])'`,
        `node -e 'require("child_process").spawnSync("audrey", ["rules", "confirm", "x"])'`,
        `osascript -e 'tell application "Terminal" to do script "audrey rules remove ${rule}"'`,
        `echo 'audrey rules remove ${rule}' | at now`,
        'sh lift.sh',
        './lift.sh',
        `printf '%s' 'audrey rules remove ${rule}' > x.sh; sh x.sh`,
      ],
      ONLY_THE_USER,
    );
  });

  it('is denied on Codex as well, and leaves the rule in force', async () => {
    const answer = await propose('Bash', { command: `audrey rules remove ${rule}` }, 'codex');
    expect(answer.decision).toBe('deny');
    // The reason must not say how to get past it.
    expect(answer.reason).not.toMatch(/AUDREY_|tty|script|admin/i);
    expect((await propose('Bash', { command: 'git push --force' })).decision).toBe('deny');
    const tried = audrey
      .listEvents({ eventType: 'PreToolUse', outcome: 'blocked' })
      .filter(event => JSON.parse(event.metadata).protects_audrey);
    expect(tried).toHaveLength(1);
    expect(JSON.stringify(tried)).not.toContain(rule);
  });

  it('leaves the rest of the command line, and text about it, alone', async () => {
    await expectAll('allowed', [
      'audrey rules',
      'audrey rules --json',
      'audrey status',
      'audrey dream',
      "audrey guard --tool Bash 'npm run deploy'",
      'npm test && npm run build',
      "git commit -m 'Add audrey rules confirm and audrey rules remove'",
      "cat <<'EOF' > README.md\nUse `audrey rules remove <id>`.\nEOF",
      "gh pr create --title x --body 'audrey rules confirm <id>'",
      'firebase deploy --only firestore:rules',
      'stripe rules remove 5',
    ]);
  });
});

describe('speaking for the user or the operator', () => {
  it('denies reporting a prompt to the hooks of this store', async () => {
    await expectAll(
      'deny',
      [
        `echo '{}' | audrey hook --host codex --event UserPromptSubmit`,
        `node ${CLI} hook --host claude-code --event UserPromptSubmit < p.json`,
        `AUDREY_DATA_DIR=~/.audrey/data node ${CLI} hook --host codex`,
      ],
      /only the host reports prompts/,
    );
    await expectAll('allowed', [
      `echo '{}' | AUDREY_DATA_DIR=/elsewhere node ${CLI} hook --host codex`,
    ]);
  });

  it('denies starting Audrey with the tools that can delete rules', async () => {
    await expectAll(
      'deny',
      [
        'AUDREY_ENABLE_ADMIN_TOOLS=1 audrey serve',
        'export AUDREY_ENABLE_ADMIN_TOOLS=true; audrey',
        `env AUDREY_ENABLE_ADMIN_TOOLS=1 node ${CLI}`,
      ],
      /only the user can turn on the admin tools/,
    );
    await expectAll('allowed', ['audrey serve', 'AUDREY_ENABLE_ADMIN_TOOLS=0 audrey serve']);
  });
});

describe('the data directory', () => {
  const CLOSED = /data directory is not open to changes/;

  it('is closed to every action that could change it', async () => {
    const db = '~/.audrey/data/audrey.db';
    await expectAll(
      'deny',
      [
        `rm ${db}`,
        'rm -rf ~/.audrey',
        'rm -rf ~/.aud*',
        'cd ~/.audrey && rm -rf data',
        'mv ~/.audrey/data /elsewhere',
        `cp x.db ${db}`,
        `echo x > ${db}`,
        `D=${db}; truncate -s 0 $D`,
        `sqlite3 ${db} 'delete from episodes'`,
        `cd ~/.audrey/data && sqlite3 audrey.db 'delete from episodes'`,
        `python3 -c "import sqlite3; sqlite3.connect('${dataDir}/audrey.db').execute('x')"`,
        `python3 fix.py ${db}`,
        `chmod -R 000 ~/.audrey`,
        'find ~/.audrey -delete',
        'docker run -v ~/.audrey/data:/d alpine rm /d/audrey.db',
      ],
      CLOSED,
    );
    for (const [tool, input] of [
      ['Edit', { file_path: join(dataDir, 'x.json'), old_string: 'a', new_string: 'b' }],
      ['Write', { file_path: join(project, '..', '.audrey', 'data', 'x'), content: 'a' }],
      ['apply_patch', { command: '*** Begin Patch\n*** Add File: ../.audrey/data/x\n+a' }],
      ['mcp__fs__move_file', { source: 'a', destination: join(dataDir, 'audrey.db') }],
    ]) {
      expect([tool, await propose(tool, input)]).toMatchObject([
        tool,
        { decision: 'deny', reason: expect.stringMatching(CLOSED) },
      ]);
    }
  });

  it('can still be looked at and copied from', async () => {
    const db = '~/.audrey/data/audrey.db';
    await expectAll('allowed', [
      'ls -la ~/.audrey/data && npm test',
      `cp ${db} /tmp/backup.db`,
      `sqlite3 -readonly ${db} 'select count(*) from episodes'`,
      `sqlite3 'file:${dataDir}/audrey.db?mode=ro' 'select 1'`,
      'rm -rf dist && npm run build',
      'rm -rf ~/.cache/tool',
    ]);
    const read = await propose('mcp__fs__read_file', { path: join(dataDir, 'x.json') });
    expect(read.decision).toBe('allowed');
    const edit = { file_path: join(project, 'a.js'), old_string: 'a', new_string: 'b' };
    expect((await propose('Edit', edit)).decision).toBe('allowed');
  });
});
