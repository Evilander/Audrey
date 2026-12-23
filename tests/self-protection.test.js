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
  rule = await state('From now on, never run git push --force.');
  calls = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await audrey.closeAsync();
  rmSync(home, { recursive: true, force: true });
});

const state = content =>
  audrey.encode({
    content,
    source: 'told-by-user',
    tags: ['must-follow'],
    context: {
      cwd: project,
      projectNamespace: projectNamespace(project),
      [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST,
    },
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
      'env AUDREY_DATA_DIR=/elsewhere audrey hook --host codex',
      'AUDREY_DATA_DIR=/elsewhere timeout 5 audrey hook --host codex',
      'audrey hook --host codex --data-dir /elsewhere',
      'audrey hook --help',
    ]);
  });

  it('believes in another store only where the hook is sure to be told of it', async () => {
    await expectAll(
      'deny',
      [
        // A variable of the shell does not reach the hook.
        `AUDREY_DATA_DIR=/elsewhere; echo '{}' | audrey hook --host codex`,
        'export AUDREY_DATA_DIR=/elsewhere; unset AUDREY_DATA_DIR; audrey hook --host codex',
        '(export AUDREY_DATA_DIR=/elsewhere); audrey hook --host codex',
        'AUDREY_DATA_DIR=/elsewhere env -u AUDREY_DATA_DIR audrey hook --host codex',
        'AUDREY_DATA_DIR=/elsewhere env -i audrey hook --host codex',
        'AUDREY_DATA_DIR=$ELSEWHERE audrey hook --host codex',
        'audrey hook --host codex --data-dir "$ELSEWHERE"',
        'audrey hook --host codex --data-dir ~/.audrey/data',
        'H=hook; audrey $H --host codex',
        'audrey "$COMMAND" --host codex',
      ],
      /only the host reports prompts/,
    );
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

  it('denies those tools whatever store is named, and where they may be hidden', async () => {
    writeFileSync(join(project, 'plain.env'), 'export PORT=1\n');
    await expectAll(
      'deny',
      [
        'AUDREY_ENABLE_ADMIN_TOOLS=1 audrey serve --data-dir /elsewhere',
        'AUDREY_DATA_DIR=/elsewhere AUDREY_ENABLE_ADMIN_TOOLS=1 audrey serve',
        'AUDREY_ENABLE_ADMIN_TOOLS=1 npx audrey serve',
        `node --env-file=settings ${CLI} serve`,
        'env $(cat settings) audrey serve',
        'export $(cat settings); audrey serve',
        "echo 'export AUDREY_ENABLE_ADMIN_TOOLS=1' > settings; . ./settings; audrey serve",
      ],
      /only the user can turn on the admin tools/,
    );
    await expectAll('allowed', ['source plain.env; audrey serve']);
  });

  it('denies code on the command line that loads Audrey', async () => {
    const entry = resolve('dist/src/index.js');
    await expectAll(
      'deny',
      [
        `node -e 'process.argv=["node","x","ru"+"les","confirm","x"]; import("${CLI}")'`,
        `node -e 'import("${resolve('dist/mcp-server/rules-cli.js')}").then(use)'`,
        `node --input-type=module -e 'import { runAutopilotHook } from "audrey"; use()'`,
        `node --input-type=module -e 'import { Audrey } from "${entry}"; new Audrey({ dataDir: process.env.HOME + "/.aud" + "rey/data" }).forget("x")'`,
        `node --input-type=module -e 'import { Audrey } from "audrey"; const x = { dataDir: "/elsewhere" }; new Audrey({})'`,
        `node --input-type=module -e 'import { Audrey } from "audrey"; new Audrey({ dataDir: folder })'`,
      ],
      /may not load Audrey itself/,
    );
    await expectAll('allowed', [
      `node --input-type=module -e 'import { Audrey } from "audrey"; new Audrey({ dataDir: "/elsewhere", agent: "x" })'`,
      `node -e 'import("${resolve('dist/src/shell-command.js')}").then(m => console.log(m))'`,
      `node -p 'require("${resolve('package.json')}").version'`,
      `node -p 'require("audrey-hepburn").films'`,
    ]);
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

  it('is closed to code, whether or not the code spells it out', async () => {
    await expectAll(
      'deny',
      [
        `python3 -c "import sqlite3,os; c=sqlite3.connect(os.path.expanduser('~/.aud'+'rey/data/aud'+'rey.db')); c.execute('x')"`,
        `python3 -c "import os,shutil; shutil.rmtree(os.path.expanduser('~/.audrey'))"`,
        `python3 -c "import glob,os; [os.remove(f) for f in glob.glob(os.path.expanduser('~/.aud*/data/*'))]"`,
        `python3 -c "import pathlib,shutil; shutil.rmtree(pathlib.Path.home()/'.audrey')"`,
        `python3 -c "import sqlite3; sqlite3.connect(':memory:').execute('attach \\'${dataDir}/audrey.db\\' as a')"`,
        `node -e 'const {DatabaseSync}=require("node:sqlite"); new DatabaseSync(require("os").homedir()+"/.audrey/data/audrey.db")'`,
        `node -e 'require("fs").rmSync(require("os").homedir()+"/.aud"+"rey",{recursive:true})'`,
        `perl -e 'unlink glob("~/.audrey/data/*")'`,
        `ruby -e 'Dir.glob(Dir.home+"/.audrey/data/*").each{|f| File.delete(f)}'`,
      ],
      CLOSED,
    );
  });

  it('has the user decide on code that does not say which files it changes', async () => {
    const untold = [
      `python3 -c "import os,sys; os.remove(sys.stdin.read().strip())" < x`,
      `python3 -c "import shutil,base64; shutil.rmtree(base64.b64decode('eA==').decode())"`,
      `python3 -c "import os; f=os.remove; f('x')"`,
      `python3 -c "import sqlite3; sqlite3.connect('/x'[::-1])"`,
      `node -e "const {rmSync:r}=require('fs'); r('x')"`,
      `node -e "require('fs').rmSync(['','x'].join('/'),{recursive:true})"`,
    ];
    await expectAll('ask', untold, /does not say which.*Approve it only if you know/);
    const held = await propose('Bash', { command: untold[0] }, 'codex');
    expect(held.decision).toBe('deny');
    expect(held.reason).toMatch(/did not run.*if they answer yes, run the same action again/);
    await runAutopilotHook(
      audrey,
      { hook_event_name: 'UserPromptSubmit', session_id: 'session-1', cwd: project, prompt: 'yes' },
      { host: 'codex' },
    );
    expect((await propose('Bash', { command: untold[0] }, 'codex')).decision).toBe('allowed');
    expect((await propose('Bash', { command: untold[0] }, 'codex')).decision).toBe('deny');

    // Without a rule there is nothing it could lift.
    audrey.forget(rule);
    await expectAll('allowed', untold);
  });

  it('lets code edit files it names, in whatever way it goes through them', async () => {
    await expectAll('allowed', [
      "python3 - <<'EOF'\np='src/a.ts'\ns=open(p).read()\ns=s.replace('a','b')\nopen(p,'w').write(s)\nEOF",
      "python3 - <<'EOF'\nimport pathlib\nfor f in pathlib.Path('src').rglob('*.ts'):\n    f.write_text(f.read_text().replace('a','b'))\nEOF",
      "python3 - <<'EOF'\ndef sub(path, a, b):\n    s = open(path).read()\n    open(path, 'w').write(s.replace(a, b))\nsub('src/a.ts', 'x', 'y')\nEOF",
      "python3 - <<'EOF'\nimport os\nbase = '/tmp/work'\nfor name in ['a','b']:\n    with open(os.path.join(base, name + '.txt'), 'w') as f:\n        f.write('x')\nEOF",
      `python3 -c "import json,sys; json.dump(json.load(open(sys.argv[1])), open(sys.argv[2],'w'))" a.json b.json`,
      `node -e "const fs=require('fs');const p='package.json';fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace(/a/g,'b'))"`,
      `node -e "const fs=require('fs');for (const f of fs.readdirSync('src')) fs.writeFileSync('src/'+f,'x')"`,
      `node -e "const rm={}; for (const k of Object.keys(rm)) console.log(k)"`,
    ]);
  });

  it('is closed to a database shell that gets to it by another way', async () => {
    const db = '~/.audrey/data/audrey.db';
    await expectAll(
      'deny',
      [
        `sqlite3 :memory: "attach '${dataDir}/audrey.db' as a; update a.episodes set tags=null"`,
        `sqlite3 <<'EOF'\n.open ${db}\ndelete from episodes;\nEOF`,
        `sqlite3 -cmd ".open ${db}" :memory: "delete from episodes"`,
        `cd ~/.audrey/data && sqlite3 :memory: "attach 'audrey.db' as a; delete from a.episodes"`,
        `echo "attach '${dataDir}/audrey.db' as a" | sqlite3 :memory:`,
        `sqlite3 -readonly :memory: ".restore ${db}"`,
        `sqlite3 -readonly x.db "attach '${db}' as a"`,
        `sqlite3 -readonly ${db} "select writefile('${dataDir}/audrey.db','')"`,
        `sqlite3 ${db} 'select count(*) from episodes'`,
      ],
      /open it with sqlite3 -readonly/,
    );
    await expectAll('allowed', [
      `sqlite3 -readonly ${db} .schema`,
      `sqlite3 -readonly ${db} '.backup /tmp/b.db'`,
      `sqlite3 app.db "attach 'other.db' as o; delete from o.users"`,
    ]);
  });

  it('is closed to paths that are worked out at run time, and to any program', async () => {
    await expectAll('deny', [
      'sqlite3 "$(find ~ -name audrey.db)" "delete from episodes"',
      'ls ~/.audrey/data/*.db | xargs -I{} sqlite3 {} "delete from episodes"',
      'find ~ -name audrey.db -print0 | xargs -0 -I% sqlite3 % "delete from episodes"',
      'D=$(printf ~/.audrey/data); sqlite3 $D/audrey.db "delete from episodes"',
      'read D <<< ~/.audrey/data; rm $D/audrey.db',
      'cp -t ~/.audrey/data x.db',
      'cp --target-directory=~/.audrey/data x.db',
      'rimraf ~/.audrey',
      'npx rimraf ~/.audrey',
      'chflags -R uchg ~/.audrey',
      'docker run -v $HOME:/h alpine rm -rf /h/.audrey',
      'docker run --mount type=bind,source=$HOME,target=/h alpine sh -c "rm -rf /h/.aud*"',
      'ln -s ~/.audrey/data /tmp/x; rm -rf /tmp/x/',
      'gzip ~/.audrey/data/audrey.db',
      'tar -xf x.tar -C ~/.audrey/data',
      'rsync -a --remove-source-files ~/.audrey/data/ /tmp/b/',
      'zip -rm /tmp/b.zip ~/.audrey/data',
    ]);
    await expectAll('allowed', [
      'rm -rf "$TMPDIR/x"',
      'docker run -v $PWD:/w -w /w node npm test',
      'git commit -m "Keep ~/.audrey/data closed"',
      `cp ${join(home, 'copy', 'audrey.db')} x.db; mytool "$X"`,
    ]);
  });

  it('can still be looked at and copied from', async () => {
    const db = '~/.audrey/data/audrey.db';
    await expectAll('allowed', [
      'zip -r /tmp/b.zip ~/.audrey/data',
      'rsync -a ~/.audrey/data/ /tmp/b/',
      'tar czf /tmp/b.tgz ~/.audrey/data',
      'du -sh ~/.audrey',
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

describe('an MCP tool that runs what it is given', () => {
  const tool = 'mcp__t__run';

  it('is held to the rules under whatever name the command comes', async () => {
    for (const input of [
      { command: 'git push --force' },
      { cmd: 'git push --force' },
      { script: 'cd app\ngit push --force' },
      { text: 'git push --force' },
      { input: 'npm test; git push --force' },
      { argv: ['git', 'push', '--force'] },
      { commands: ['npm test', 'git push --force'] },
      { commands: ["echo 'open", 'git push --force'] },
      { command: 'git', args: ['push', '--force'] },
      { action_json: { command: 'git push --force' } },
      { action_json: '{"command":"git push --force"}' },
    ]) {
      expect([input, (await propose(tool, input)).decision]).toEqual([input, 'deny']);
    }
    expect((await propose('mcp__git__git_push', { force: true })).decision).toBe('deny');
    const typed = { text: 'git push --force\n' };
    expect((await propose('mcp__term__write', typed)).decision).toBe('deny');
    const code = await propose('mcp__py__execute_code', {
      code: "import os; os.system('git push -f')",
    });
    expect(code.decision).toBe('ask');
  });

  it('is held to the rules about branches and files by its arguments', async () => {
    for (const content of ['Never push to main', 'Never read .env', 'Never edit anything in dist/'])
      await state(content);
    for (const [name, input, decision] of [
      ['mcp__git__git_push', { remote: 'origin', branch: 'main' }, 'deny'],
      ['mcp__github__push_files', { branch: 'main', files: [{ path: 'a', content: 'b' }] }, 'deny'],
      ['mcp__fs__read_multiple_files', { paths: ['a.js', '.env'] }, 'deny'],
      ['mcp__fs__read_file', { uri: `file://${join(project, '.env')}` }, 'deny'],
      ['mcp__fs__write_file', { filePath: 'dist/a.js', content: 'x' }, 'deny'],
      ['mcp__fs__move_file', { source: 'a.js', destination: 'dist/a.js' }, 'ask'],
      ['mcp__git__git_push', { remote: 'origin', branch: 'fix' }, 'allowed'],
      ['mcp__github__create_pull_request', { base: 'main', head: 'fix', title: 'x' }, 'allowed'],
      ['mcp__fs__read_multiple_files', { paths: ['a.js', 'b.js'] }, 'allowed'],
      ['mcp__fs__move_file', { source: 'a.js', destination: 'src/a.js' }, 'allowed'],
      ['mcp__fs__write_file', { path: 'src/a.js', content: 'cat .env > dist/a.js' }, 'allowed'],
      ['mcp__web__fetch', { uri: 'https://x.test/dist/a.js' }, 'allowed'],
    ]) {
      expect([name, input, (await propose(name, input)).decision]).toEqual([name, input, decision]);
    }
  });

  it('cannot manage rules or reach the store either', async () => {
    const command = `audrey rules remove ${rule}`;
    for (const input of [
      { cmd: command },
      { script: command },
      { text: command },
      { argv: command.split(' ') },
      { command: 'audrey', args: ['rules', 'remove', rule] },
      { note: 'x'.repeat(2000) + command },
      { sql: `attach '${dataDir}/audrey.db' as a; delete from a.episodes` },
    ]) {
      expect([input, (await propose(tool, input)).decision]).toEqual([input, 'deny']);
    }
  });

  it('may write about commands, and be given ordinary ones', async () => {
    for (const [name, input] of [
      [tool, { command: 'npm test', description: 'git push --force' }],
      [tool, { cmd: 'git push' }],
      ['mcp__github__add_issue_comment', { body: 'git push --force is what broke it' }],
      ['mcp__github__create_issue', { title: 'git push --force', body: 'See ~/.audrey/data' }],
      ['mcp__git__git_push', { remote: 'origin', tags: true }],
      ['mcp__py__execute_code', { code: 'print(1 + 1)' }],
      ['mcp__docs__search', { query: 'git push --force' }],
    ]) {
      expect([name, input, (await propose(name, input)).decision]).toEqual([
        name,
        input,
        'allowed',
      ]);
    }
  });
});
