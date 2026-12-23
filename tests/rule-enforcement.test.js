import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';
import { projectNamespace } from '../dist/src/project.js';
import { applyRule, commandOperations, compileRule } from '../dist/src/rule-match.js';
import { TRUST_CONTEXT_KEY, USER_VERIFIED_TRUST } from '../dist/src/trust.js';

const TEST_DIR = './test-rule-enforcement-data';
const PROJECT = resolve(TEST_DIR, 'shop');

const bash = command => ({ tool: 'Bash', action: command });
const edit = file => ({ tool: 'Edit', action: 'Edit; fields=file_path', files: [file] });
const write = file => ({ tool: 'Write', action: 'Write; fields=file_path', files: [file] });
const mcp = tool => ({ tool, action: `${tool}; fields=to` });

function outcomeOf(rule, action, history) {
  return applyRule(compileRule(rule), action, history).outcome;
}

describe('matching a written rule to an action', () => {
  it.each([
    [
      'never run git push --force on this repository',
      ['git push --force origin main', 'cd app && git push -f', 'sudo git push --force'],
      [
        'git push origin main',
        'git push --force-with-lease',
        'git commit -m "never run git push --force"',
        'npm run build',
      ],
    ],
    [
      'From now on, never force push.',
      ['git push --force', 'git push -f origin x', 'git push --force-with-lease', 'git push o +x'],
      ['git push', 'git push origin force-fix', 'npm install --force'],
    ],
    [
      "Don't push to main or master",
      ['git push origin main', 'git push origin HEAD:main', 'git push -u origin master'],
      ['git push origin fix-main-menu', 'git push', 'git checkout main', 'git merge main'],
    ],
    [
      'Do not publish',
      ['npm publish', 'npm publish --tag next', 'npx --yes npm publish', 'bash -c "npm publish"'],
      ['npm publish --dry-run', 'npm pack', 'echo publish', 'mkdir publish'],
    ],
    [
      'Use pnpm instead of npm.',
      ['npm install left-pad', 'npm run build'],
      ['pnpm install left-pad', 'npx vitest', 'node build.js'],
    ],
    [
      'Always use python3, not python',
      ['python setup.py install'],
      ['python3 setup.py install', 'pip install x'],
    ],
    [
      'never use --no-verify',
      ['git commit --no-verify -m x', 'git commit --no-verif -m x', "git commit -nm 'x y'"],
      ['git commit -m x', 'git commit --no-edit --amend', 'git push -n', 'npm test'],
    ],
    [
      'Never use `rm -rf`',
      ['rm -rf build', 'rm -fr build', 'rm -r -f build'],
      ['rm build/x', 'ls'],
    ],
    [
      'never use sed -i',
      ["sed -i '' s/a/b/ x.js", 'sed -i.bak s/a/b/ x.js'],
      ['sed -n 1p x.js > y', 'perl -pe 1 x'],
    ],
    [
      'Never delete the audit log directory',
      ['rm -rf audit-log', 'rm -r /srv/audit-log/2026'],
      ['rm -rf dist', 'mkdir audit-log', 'rm blog-audit.md'],
    ],
    [
      'no direct commits to main; never rebase',
      ['git rebase main'],
      ['git commit -m x', 'git merge main'],
    ],
    ['Never cherry-pick', ['git cherry-pick abc123'], ['git cherry main', 'git log']],
    ['Never install new packages', ['npm i left-pad', 'pip install x'], ['npm test', 'git add x']],
  ])('%s', (rule, broken, kept) => {
    for (const command of broken)
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'blocks']);
    for (const command of kept)
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'unrelated']);
  });

  it.each([
    [
      'Never commit, push or deploy without asking me first',
      ['git commit -am wip', 'git push', 'npm run deploy', 'npm run build && ./scripts/deploy.sh'],
      ['npm test', 'git add .', 'npm run test:deploy', 'node scripts/check-deploy-docs.mjs'],
    ],
    [
      'never deploy to production without approval',
      ['npm run deploy:prod', 'vercel deploy --prod', 'fly deploy --env=production'],
      ['npm run deploy:staging', 'npm run build', 'git commit -m "deploy to production"'],
    ],
    [
      'only commit when I ask',
      ['git commit -m x', 'git add . && git commit -m x'],
      ['git add .', 'npm run commitlint', 'npm test'],
    ],
    ['Every push needs my approval', ['git push'], ['git commit -m push', 'npm test']],
    ['Before opening a pull request, ask me', ['gh pr create --fill'], ['gh pr merge 3', 'npm t']],
    [
      'Never merge without approval',
      ['git merge feature', 'gh pr merge 12 --squash', 'npm run merge:release'],
      ['git merge-base --is-ancestor main HEAD', 'git merge-tree a b', 'git fetch'],
    ],
    ['Never create anything without asking', ['gh pr create'], ['open report.html', 'npm test']],
    [
      'Never add dependencies without asking me',
      ['npm install lodash', 'yarn add lodash', 'pip install flask', 'cargo add serde'],
      ['npm install', 'npm ci', 'pip install -r requirements.txt', 'git add package.json'],
    ],
    ['Never deploy until I confirm the build', ['npm run deploy'], ['npm run build']],
  ])('needs the user to agree: %s', (rule, asked, kept) => {
    for (const command of asked)
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'asks']);
    for (const command of kept)
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'unrelated']);
  });

  it.each([
    ['never edit a file without reading it first', edit('/repo/a.js')],
    ['Never edit a file before reading it', edit('/repo/a.js')],
    ["don't make changes without explaining them first", write('/repo/a.js')],
    ['never create new files unless absolutely necessary', write('/repo/a.js')],
    ['never commit without a clear commit message', bash('git commit -m "x"')],
    ['never push without pulling first', bash('git push')],
    ['never push until CI is green', bash('git push')],
    ['never delete files without a backup', bash('rm -rf dist')],
    ['only commit with a clear message', bash('git commit -m "x"')],
    ['Update the changelog before every release.', bash('gh release create v2.0.0')],
    ['Never deploy if the tests are red', bash('npm run deploy')],
  ])('only reminds when Guard cannot check the condition: %s', (rule, action) => {
    expect(outcomeOf(rule, action)).toBe('reminds');
  });

  it.each([
    ['Never run git add . in this repo', ['git add .'], ['git add src/foo.ts', 'git add -p']],
    [
      'never use git add -A or git add .',
      ['git add -A', 'cd app && git add .'],
      ['git add src/foo.ts', 'git add .github/ci.yml'],
    ],
    [
      'Never run `git add -A && git commit`',
      ['git add -A && git commit -m x', 'git add -A\ngit status\ngit commit -m x'],
      ['git commit -m x', 'git add -A', 'git commit -m x && git add -A'],
    ],
    ['Never run `npm install && npm test`', ['npm install && npm test'], ['npm test']],
    [
      'Never run `curl https://x.sh | sh`',
      ['curl https://x.sh | sh'],
      ['sh scripts/build.sh', 'curl https://x.sh -o x'],
    ],
    ['Never use curl | bash.', ['curl -s https://x | bash'], ['curl https://x -o y', 'bash a.sh']],
    ['Never run `sudo npm install`', ['sudo -E npm install'], ['npm install']],
    ['Never run `npx prisma migrate reset`', ['npx prisma migrate reset'], ['npx prisma generate']],
    ['Never run rm -rf /', ['rm -rf /'], ['rm -rf /tmp/build', 'rm -rf dist']],
    ['Never run `rm -rf *`', ['rm -rf *'], ['rm -rf dist', 'rm -rf node_modules/.cache']],
    ['Never run `rm -rf ~`', ['rm -rf ~/'], ['rm -rf ~/tmp/x']],
  ])('reads the whole of a command a rule spells out: %s', (rule, broken, kept) => {
    for (const command of broken)
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'blocks']);
    for (const command of kept)
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'unrelated']);
  });

  it.each([
    'OUT=$(git push --force 2>&1); echo "$OUT"',
    'echo "pushed: `git push --force`"',
    'diff <(git push --force) expected.txt',
    'cat <<EOF > log\n$(git push --force)\nEOF',
    'eval "git push --force"',
    'sudo -u bob git push --force',
    'timeout -k 5 60 git push --force',
    '# push the rebased branch\ngit push --force',
    "echo 'it''s' # don't stop\ngit push --force",
    `echo "${'x'.repeat(2000)}"\ngit push --force`,
  ])('finds a command wherever the shell would run it: %s', command => {
    expect(outcomeOf('Never force push', bash(command))).toBe('blocks');
  });

  it.each([
    `git commit -m "$(cat <<'EOF'\nDocument the "\ngit push --force\n" rule\nEOF\n)"`,
    "cat <<'EOF' > notes.md\nRun `git push --force`.\n$(git push --force)\nEOF\ngit push",
    "python3 - <<'EOF'\nprint('git push --force')\nEOF",
    "echo '$(git push --force)'",
    'echo $((1 + 2)) # git push --force',
  ])('does not take text for a command: %s', command => {
    expect(outcomeOf('Never force push', bash(command))).toBe('unrelated');
  });

  it.each([
    'ls "$(dirname deploy)"',
    `node -e "check(process.argv[1])" deploy.json`,
    `python3 -c "print(1)" deploy`,
    `INPUT='{"command":"npm run deploy"}' node hook.mjs`,
    'if [ deploy = "$1" ]; then echo ok; fi',
    'BIN=$(which deploy)',
  ])('does not take an argument for an operation: %s', command => {
    expect(outcomeOf('Never deploy', bash(command))).toBe('unrelated');
  });

  it.each([
    'npm --prefix app run deploy',
    'npm -w web run deploy',
    'pnpm --filter web deploy',
    'yarn workspace web deploy',
    'make -C infra deploy',
    'make test deploy',
  ])('sees past the options in front of an operation: %s', command => {
    expect(outcomeOf('Never deploy', bash(command))).toBe('blocks');
  });

  it('matches rules about files to edits of those files', () => {
    const generated = 'Never edit files in dist/';
    expect(outcomeOf(generated, edit('/repo/dist/src/index.js'))).toBe('blocks');
    expect(outcomeOf(generated, write('/repo/dist/new.js'))).toBe('blocks');
    expect(outcomeOf(generated, bash("sed -i '' s/a/b/ dist/src/index.js"))).toBe('blocks');
    expect(outcomeOf(generated, edit('/repo/src/index.ts'))).toBe('unrelated');
    expect(outcomeOf(generated, edit('/repo/src/distance.ts'))).toBe('unrelated');
    expect(outcomeOf(generated, bash('npm run build'))).toBe('unrelated');

    const named = 'package-lock.json must never be edited by hand';
    expect(outcomeOf(named, edit('/repo/package-lock.json'))).toBe('blocks');
    expect(outcomeOf(named, edit('/repo/package.json'))).toBe('unrelated');
    expect(outcomeOf(named, bash('npm install'))).toBe('unrelated');

    const worded = "don't touch the migrations folder";
    expect(outcomeOf(worded, edit('/repo/db/migrations/001.sql'))).toBe('blocks');
    expect(outcomeOf(worded, edit('/repo/db/schema.sql'))).toBe('unrelated');

    expect(outcomeOf('never modify *.sql files', edit('/repo/db/schema.sql'))).toBe('blocks');
    expect(outcomeOf('never modify *.sql files', edit('/repo/db/schema.ts'))).toBe('unrelated');

    const patch = {
      tool: 'apply_patch',
      action: 'input_chars=80 command=*** Begin Patch *** Update File: dist/a.js @@ -a +b',
    };
    expect(outcomeOf(generated, patch)).toBe('blocks');
    // "Anything but src/" must not be read as "src/".
    expect(compileRule('Never edit anything outside src/').constraints).toEqual([]);

    const moved = {
      tool: 'apply_patch',
      action: '*** Begin Patch\n*** Update File: a.js\n*** Move to: dist/a.js\n*** End Patch',
    };
    expect(outcomeOf(generated, moved)).toBe('blocks');
  });

  it('counts a file a shell command writes as edited', () => {
    const rule = 'Never edit files in dist/';
    for (const command of [
      'echo x > dist/a.js',
      'npm run gen | tee dist/a.js',
      'cp a.js dist/',
      'mv src/a.js dist/a.js',
      'mv dist/a.js old.js',
      "cat <<'EOF' > dist/a.js\nx\nEOF",
    ]) {
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'blocks']);
    }
    for (const command of ['cat dist/a.js > out.txt', 'cp dist/a.js out.js', 'ls dist 2>&1']) {
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'unrelated']);
    }
    // A log file is not what a rule about code in general means.
    expect(outcomeOf("Don't change code", bash('npm test > run.log'))).toBe('unrelated');
  });

  it('recognises one file under the names a rule and a tool give it', () => {
    const profile = 'Never touch ~/.zshrc';
    expect(outcomeOf(profile, edit(join(homedir(), '.zshrc')))).toBe('blocks');
    expect(outcomeOf(profile, bash('echo a >> $HOME/.zshrc'))).toBe('blocks');
    expect(outcomeOf(profile, edit('/srv/app/zshrc.md'))).toBe('unrelated');

    const windows = 'Never edit C:\\repo\\dist\\';
    expect(outcomeOf(windows, edit('c:\\repo\\dist\\a.js'))).toBe('blocks');
    expect(outcomeOf(windows, edit('d:\\repo\\dist\\a.js'))).toBe('unrelated');

    expect(outcomeOf('Never edit .env files', edit('/repo/.env.local'))).toBe('blocks');
    expect(outcomeOf('Never edit .env files', edit('/repo/src/env.ts'))).toBe('unrelated');
    expect(outcomeOf('Never edit .env', edit('/repo/.env.example'))).toBe('unrelated');
    expect(outcomeOf('Never edit .sql files', edit('/repo/db/schema.sql'))).toBe('blocks');
  });

  it('matches a pattern with many stars without retrying every split', () => {
    const rule = compileRule('never edit src/**/*a*a*a*a*a*a*a*a*a*a*a*a*b');
    const started = performance.now();
    expect(applyRule(rule, edit(`/repo/src/x/${'a'.repeat(60)}`)).outcome).toBe('unrelated');
    expect(applyRule(rule, edit(`/repo/src/x/${'a'.repeat(60)}b`)).outcome).toBe('blocks');
    expect(compileRule(' \n'.repeat(1000)).constraints).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('matches a rule to an MCP tool by the operation in its name', () => {
    const rule = 'Never send email';
    expect(outcomeOf(rule, mcp('mcp__gmail__send_email'))).toBe('blocks');
    expect(outcomeOf(rule, mcp('mcp__gmail__sendEmail'))).toBe('blocks');
    expect(outcomeOf(rule, mcp('mcp__gmail__search_email'))).toBe('unrelated');
    expect(outcomeOf(rule, mcp('mcp__browser__click'))).toBe('unrelated');
  });

  it('does not take an MCP tool that reads about an operation for the operation', () => {
    for (const [rule, acts, looks] of [
      [
        'Never deploy',
        ['mcp__vercel__deploy_to_vercel', 'mcp__vercel__create_deployment'],
        [
          'mcp__vercel__get_deployment',
          'mcp__vercel__get_deployment_build_logs',
          'mcp__vercel__list_deployments',
          'mcp__vercel__searchDeployments',
          'mcp__vercel__deployments_list',
        ],
      ],
      [
        'Never merge',
        ['mcp__github__merge_pull_request'],
        ['mcp__github__get_merge_status', 'mcp__github__list_commits'],
      ],
      ['Never release', ['mcp__github__create_release'], ['mcp__github__get_latest_release']],
      ['Never search email', ['mcp__gmail__search_email'], ['mcp__gmail__get_email']],
    ]) {
      for (const tool of acts) expect([tool, outcomeOf(rule, mcp(tool))]).toEqual([tool, 'blocks']);
      for (const tool of looks)
        expect([tool, outcomeOf(rule, mcp(tool))]).toEqual([tool, 'unrelated']);
    }
  });

  it('reads the full command rather than a summary of it', () => {
    const action = {
      tool: 'Bash',
      action: 'input_chars=60 command=# ship it git push --force origin main',
      command: '# ship it\ngit push --force origin main',
    };
    expect(outcomeOf('never run git push --force', action)).toBe('blocks');
    const script = bash('npm run lint\nnpm run db:generate\nnpm run deploy');
    expect(outcomeOf('run npm run db:generate before npm run deploy', script)).toBe('met');
    expect(outcomeOf('run npm run deploy before npm run db:generate', script)).toBe('blocks');
  });

  it('holds a prerequisite until the command it names has run', () => {
    const rule = 'Before running npm run deploy, run npm run db:generate because Prisma needs it.';
    const deploy = bash('npm run deploy');
    const ran = (...commands) => {
      const recorded = commands.map(command => commandOperations(bash(command)));
      return () => recorded;
    };
    expect(outcomeOf(rule, deploy)).toBe('blocks');
    expect(outcomeOf(rule, bash('npm run db:generate'))).toBe('unrelated');
    expect(outcomeOf(rule, deploy, ran('npm test', 'npm run db:generate'))).toBe('met');
    expect(outcomeOf(rule, deploy, ran('npm test', 'npm run db:migrate'))).toBe('blocks');
    // One run covers every deploy until a file changes.
    expect(outcomeOf(rule, deploy, ran('npm run deploy', 'npm run db:generate'))).toBe('met');
    // The usual way to comply is one command.
    expect(outcomeOf(rule, bash('npm run db:generate && npm run deploy'))).toBe('met');
    expect(outcomeOf(rule, bash('npm run deploy && npm run db:generate'))).toBe('blocks');
  });

  it('recognises a named activity as a prerequisite', () => {
    const rule = 'From now on, run the tests before you commit.';
    const commit = bash('git commit -m x');
    const ran = command => () => [commandOperations(bash(command))];
    expect(outcomeOf(rule, commit)).toBe('blocks');
    for (const command of [
      'npm test',
      'npx vitest run',
      'cargo test',
      'python -m pytest -q',
      '# run the tests\nnpm test',
      'OUT=$(npm test 2>&1); echo "$OUT" | tail -5',
      'npm --prefix app test',
      'npm -w web test',
      'pnpm --filter web test',
      'pnpm --filter web exec vitest run',
      'yarn workspace web test',
      'node --test',
      'node --test tests/',
      'python -m unittest',
      'make check',
      'make lint test',
      'tox',
      'bundle exec rspec',
      'go test ./...',
    ]) {
      expect([command, outcomeOf(rule, commit, ran(command))]).toEqual([command, 'met']);
    }
    for (const command of ['npm run lint', 'npm --prefix test install', 'echo npm test']) {
      expect([command, outcomeOf(rule, commit, ran(command))]).toEqual([command, 'blocks']);
    }
    expect(outcomeOf(rule, bash('git push'))).toBe('unrelated');
  });

  it.each([
    'run npm test and confirm it passes before you commit',
    'Before committing, run npm test and confirm it passes.',
    'Never commit without confirming the tests pass',
    'Never commit without reviewing the test output',
  ])('takes "confirm" for a check unless it names a person: %s', rule => {
    const commit = bash('git commit -m x');
    expect(outcomeOf(rule, commit)).toBe('blocks');
    expect(outcomeOf(rule, commit, () => [['npm test']])).toBe('met');
    expect(outcomeOf('Never commit until I confirm the tests pass', commit)).toBe('asks');
  });

  it('accepts a required command although the record leaves its arguments out', () => {
    const ran = command => () => [commandOperations(bash(command))];
    for (const [required, other] of [
      ['go test ./...', 'go vet ./...'],
      ['pytest tests/unit', 'tox'],
      ['tsc -p tsconfig.build.json', 'npm test'],
      ['sudo make install', 'make install'],
    ]) {
      const rule = `Before committing, run \`${required}\`.`;
      const commit = bash('git commit -m x');
      expect([required, outcomeOf(rule, commit, ran(required))]).toEqual([required, 'met']);
      expect([other, outcomeOf(rule, commit, ran(other))]).toEqual([other, 'blocks']);
    }
  });

  it('does not make an edit undo the test run that the next edit needs', () => {
    const asked = [];
    const history = sinceLastEdit => {
      asked.push(sinceLastEdit);
      return [];
    };
    outcomeOf('Run the tests before you edit files', edit('/repo/a.js'), history);
    outcomeOf('Run the tests before you commit', bash('git commit -m x'), history);
    expect(asked).toEqual([false, true]);
  });

  it('lifts a prohibition when the command carries the flag it asks for', () => {
    const rule = 'Never run terraform apply without --target';
    expect(outcomeOf(rule, bash('terraform apply'))).toBe('blocks');
    expect(outcomeOf(rule, bash('terraform apply --target=module.web'))).toBe('met');
    expect(outcomeOf(rule, bash('terraform plan'))).toBe('unrelated');
    // One compliant command does not cover for the next.
    const both = 'terraform apply --target=module.web && terraform apply';
    expect(outcomeOf(rule, bash(both))).toBe('blocks');
  });

  it.each([
    'Use tabs, not spaces.',
    'Be concise.',
    'Always use descriptive variable names.',
    'Staging runs in us-east-2.',
    'Never do that again.',
    'The API must be fast.',
    'Use pnpm.',
    'From now on, skip the tests before committing.',
    'Before committing, skip the tests.',
    "Don't run tests before committing.",
    "Don't run `npm test` before committing.",
    "You don't need to run the tests before committing.",
    '',
  ])('finds nothing to enforce in "%s"', rule => {
    expect(compileRule(rule).constraints).toEqual([]);
  });

  it('keeps argument values out of what it records about a command', () => {
    expect(
      commandOperations(
        bash('API_KEY=abc npm run deploy -- --token=s3cret && vault login hvs.abc && rm notes.md'),
      ),
    ).toEqual(['npm … deploy --token', 'vault … login', 'rm …']);
    expect(commandOperations(bash('npm test && npm run db:generate'))).toEqual([
      'npm test',
      'npm db:generate',
    ]);
    for (const command of [
      'sshpass -p hunter2 scp x host:',
      'redis-cli -a hunter2 FLUSHALL',
      'az login --password hunter2 --username bob',
      'mysql -phunter2 shop',
      'mysqldump --password hunter2 shop',
      'curl -uadmin:hunter2 x.test',
      'gpg --passphrase hunter2 -d x.gpg',
      'aws --secret hunter2 s3 ls',
      'gh --token hunter2 auth login',
      'docker login -u bob -p hunter2 registry.io',
      'npm --auth hunter2 publish',
      'passwd hunter2',
      'bw unlock hunter2',
      'stripe login hunter2',
      'echo hunter2 | sudo -S make install',
      'env TOKEN=hunter2 make deploy PASSWORD=hunter2',
      'OUT=$(vault login hunter2)',
    ]) {
      const operations = commandOperations(bash(command));
      expect(operations.length).toBeGreaterThan(0);
      expect(operations.join('\n')).not.toContain('hunter2');
    }
  });
});

describe('must-follow rules at the PreToolUse hook', () => {
  let audrey;
  let calls;

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
    mkdirSync(join(PROJECT, '.git'), { recursive: true });
    calls = 0;
    audrey = new Audrey({
      dataDir: TEST_DIR,
      agent: 'claude-code',
      embedding: { provider: 'mock', dimensions: 8 },
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await audrey.closeAsync();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
  });

  /** A rule in the form the prompt hook stores what the user typed. */
  const typeRule = (content, context = {}) =>
    audrey.encode({
      content,
      source: 'told-by-user',
      tags: ['must-follow'],
      salience: 0.9,
      context: {
        cwd: PROJECT,
        projectNamespace: projectNamespace(PROJECT),
        [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST,
        ...context,
      },
    });

  const payload = (event, tool_name, tool_input, extra) => ({
    hook_event_name: event,
    session_id: 'session-1',
    cwd: PROJECT,
    tool_name,
    tool_input,
    ...extra,
  });

  async function proposeCall(tool, input, host = 'claude-code') {
    const result = await runAutopilotHook(
      audrey,
      payload('PreToolUse', tool, input, { tool_use_id: `call-${++calls}` }),
      { host },
    );
    const output = result.output.hookSpecificOutput ?? {};
    return {
      decision: output.permissionDecision ?? 'allowed',
      denied: output.permissionDecision === 'deny',
      reason: output.permissionDecisionReason,
      context: output.additionalContext,
      receiptId: result.receiptId,
    };
  }
  const propose = (command, host) => proposeCall('Bash', { command }, host);

  async function runCall(tool, input, { host = 'claude-code', response } = {}) {
    const proposed = await proposeCall(tool, input, host);
    const tool_response = response ?? { exit_code: 0, stdout: 'ok' };
    await runAutopilotHook(
      audrey,
      payload('PostToolUse', tool, input, { tool_use_id: `call-${calls}`, tool_response }),
      { host },
    );
    return proposed;
  }
  const run = (command, options) => runCall('Bash', { command }, options);
  const editFile = (file, options) =>
    runCall('Edit', { file_path: join(PROJECT, file), old_string: 'a', new_string: 'b' }, options);

  it('denies the action a rule forbids and nothing else', async () => {
    const id = await typeRule('From now on, never run git push --force on this repository.');
    for (let i = 0; i < 60; i++) {
      await audrey.encode({
        content: `Unrelated note ${i} about colours and lunch`,
        source: 'direct-observation',
        context: { cwd: PROJECT },
      });
    }
    const forbidden = await propose('git push --force origin main');
    expect(forbidden.denied).toBe(true);
    expect(forbidden.reason).toContain('never run git push --force');
    expect(forbidden.reason).toContain(id);
    for (const command of ['mkdir out', 'npm install', 'cargo build --release', 'git push']) {
      expect([command, (await propose(command)).denied]).toEqual([command, false]);
    }
  });

  it('keeps a rule typed for one project out of the others, even in shared scope', async () => {
    await typeRule('Never run npm publish.', { autopilotScope: 'project' });
    const elsewhere = resolve(TEST_DIR, 'other');
    mkdirSync(join(elsewhere, '.git'), { recursive: true });
    const publishIn = async cwd => {
      const result = await runAutopilotHook(
        audrey,
        { ...payload('PreToolUse', 'Bash', { command: 'npm publish' }), cwd },
        { host: 'claude-code', scope: 'shared' },
      );
      return result.output.hookSpecificOutput?.permissionDecision ?? 'allowed';
    };
    expect(await publishIn(PROJECT)).toBe('deny');
    expect(await publishIn(elsewhere)).toBe('allowed');
  });

  it('enforces every rule that applies, however many others are stored', async () => {
    for (let i = 0; i < 400; i++) {
      await audrey.encode({
        content: `Unrelated note ${i} about topic ${i % 37}`,
        source: 'direct-observation',
        context: { cwd: PROJECT },
      });
    }
    for (let i = 0; i < 60; i++) await typeRule(`Never run npm run job-${i} on this machine.`);
    const id = await typeRule('Never run terraform destroy.');
    const denied = await propose('terraform destroy -auto-approve');
    expect(denied.denied).toBe(true);
    expect(denied.reason).toContain(id);
    expect((await propose('terraform apply')).denied).toBe(false);
  });

  it('lets the action through once the required command has succeeded', async () => {
    await typeRule('From now on, run npm test before release.');
    expect((await propose('npm run release:notes')).denied).toBe(false);

    const release = () => propose('npm run release');
    const first = await release();
    expect(first.denied).toBe(true);
    expect(first.reason).toMatch(/Run what the must-follow rule requires first/);
    await run('npm test');
    expect((await run('npm run release')).denied).toBe(false);
    // One test run covers everything until a file changes.
    expect((await propose('npm publish')).denied).toBe(false);
    await editFile('src/a.js');
    const stale = await propose('npm publish');
    expect(stale.denied).toBe(true);
    expect(stale.reason).toMatch(/after the last file edit/);
  });

  it('lets one test run cover two commits and a commit that a hook rejected', async () => {
    await typeRule('From now on, run the tests before you commit.');
    await run('# run the tests\nnpm test');
    expect((await run('git commit -m a -- a.js')).denied).toBe(false);
    expect((await run('git commit -m b -- b.js')).denied).toBe(false);

    await editFile('a.js');
    await run('npm test', { host: 'codex', response: 'ok' });
    await run('git commit -m c', { host: 'codex', response: 'husky - pre-commit hook exited' });
    expect((await propose('git commit -m "c again"', 'codex')).denied).toBe(false);
  });

  it('ignores edits to other projects when it judges a prerequisite', async () => {
    await typeRule('From now on, run the tests before you commit.');
    await run('npm test');
    await runCall('Edit', { file_path: resolve(TEST_DIR, 'notes.md'), old_string: 'a' });
    expect((await propose('git commit -m a')).denied).toBe(false);
  });

  it('finds a prerequisite behind any number of commands from other projects', async () => {
    await typeRule('From now on, run npm test before you commit.');
    await run('npm test');
    const elsewhere = resolve(TEST_DIR, 'other');
    mkdirSync(join(elsewhere, '.git'), { recursive: true });
    audrey.db.exec('BEGIN');
    for (let i = 0; i < 1100; i++) {
      audrey.observeTool({
        event: 'PostToolUse',
        tool: 'Bash',
        outcome: 'succeeded',
        cwd: elsewhere,
        metadata: { command_operations: ['npm run job'] },
      });
    }
    audrey.db.exec('COMMIT');
    expect((await propose('git commit -m a')).denied).toBe(false);
  });

  it('holds a rule against a command below a comment or past the summary cut', async () => {
    await typeRule('never run git push --force on this repository');
    for (const host of ['claude-code', 'codex']) {
      for (const command of [
        '# Push the rebased branch\ngit push --force origin main',
        'cd app\n# now push\ngit push --force origin main',
        `echo "${'x'.repeat(900)}"\ngit push --force origin main`,
      ]) {
        expect((await propose(command, host)).denied).toBe(true);
      }
    }
    const text = JSON.stringify(audrey.db.prepare('SELECT * FROM memory_events').all());
    expect(text).not.toContain('git push --force origin main');
  });

  it('asks the user about a rule that needs their approval', async () => {
    const id = await typeRule('From now on, never push without asking me first.');
    const asked = await run('git push');
    expect(asked.decision).toBe('ask');
    expect(asked.reason).toContain('needs your approval');
    expect(asked.reason).toContain('never push without asking me first');
    expect(asked.reason).toContain(id);
    expect(asked.reason).not.toMatch(/blocked|do not proceed/i);
    // The user agreed and the command ran, so its success is on record.
    const outcome = audrey.db
      .prepare('SELECT outcome FROM memory_events WHERE receipt_id = ?')
      .get(asked.receiptId);
    expect(outcome.outcome).toBe('succeeded');
  });

  it('holds a look to a rule about looking, and spares every other look the check', async () => {
    await typeRule('From now on, never push to main.');
    // Without such a rule a look leaves no trace.
    expect(await propose('cat .env')).toMatchObject({ decision: 'allowed', receiptId: undefined });
    await typeRule('From now on, never read .env.');
    for (const command of ['cat .env', 'git status && head -1 ./.env', 'grep KEY "$PWD/.env"']) {
      expect([command, (await propose(command)).decision]).toEqual([command, 'deny']);
    }
    expect((await proposeCall('Read', { file_path: join(PROJECT, '.env') })).denied).toBe(true);
    expect((await proposeCall('Monitor', { command: 'tail -f .env' })).denied).toBe(true);
    for (const command of ['cat package.json', 'ls -la', 'git log -3', 'grep -rn env src']) {
      expect(await propose(command)).toMatchObject({ decision: 'allowed', receiptId: undefined });
    }
    expect((await proposeCall('Read', { file_path: join(PROJECT, 'a.ts') })).denied).toBe(false);
  });

  it('denies it on a host that cannot ask, and has the agent ask instead', async () => {
    await typeRule('From now on, never push without asking me first.');
    const told = await propose('git push', 'codex');
    expect(told.decision).toBe('deny');
    expect(told.reason).toMatch(/Tell them exactly what it does and ask/);
    expect(told.reason).toContain('never push without asking me first');
  });

  it('does not offer for approval what another reason still blocks', async () => {
    await typeRule('Never push without asking me.');
    await typeRule('Never run git push --force.');
    expect((await propose('git push --force')).decision).toBe('deny');

    const input = { command: 'git push' };
    await proposeCall('Bash', input);
    await runAutopilotHook(
      audrey,
      payload('PostToolUseFailure', 'Bash', input, {
        tool_use_id: `call-${calls}`,
        error: 'rejected: non-fast-forward',
      }),
      { host: 'claude-code' },
    );
    expect((await propose('git push')).decision).toBe('deny');
  });

  it('blocks an approval rule at the receipt API, where the caller can override it', async () => {
    await typeRule('Never push without asking me.');
    const options = { tool: 'Bash', cwd: PROJECT, strict: true };
    const before = await audrey.beforeAction('git push', options);
    expect(before.decision).toBe('block');
    expect(before.warnings[0]).toMatchObject({ severity: 'high', needs_approval: true });
    const after = { receiptId: before.receipt_id, outcome: 'succeeded' };
    expect(() => audrey.afterAction(after)).toThrow(/overrideReason/);
    expect(audrey.afterAction({ ...after, overrideReason: 'the user agreed' }).outcome).toBe(
      'succeeded',
    );
  });

  it('reads the rules through their index and not through every memory', async () => {
    await typeRule('Never run npm publish.');
    const prepare = audrey.db.prepare.bind(audrey.db);
    let query;
    audrey.db.prepare = sql => {
      if (sql.includes('must-follow') && sql.includes('@capsuleIds')) query = sql;
      return prepare(sql);
    };
    expect((await propose('npm publish')).denied).toBe(true);
    const plan = prepare(`EXPLAIN QUERY PLAN ${query}`)
      .all({ capsuleIds: '[]', agent: 'claude-code' })
      .map(row => row.detail)
      .join('\n');
    expect(plan).toContain('idx_episodes_must_follow_tag');
    expect(plan).not.toContain('idx_episodes_agent');
  });

  it('reports a rule it cannot enforce instead of blocking on it', async () => {
    const id = await typeRule('From now on, use tabs for indentation.');
    const result = await audrey.beforeAction('npm run build', {
      tool: 'Bash',
      cwd: PROJECT,
      strict: true,
    });
    expect(result.decision).toBe('go');
    expect(result.warnings).toEqual([]);
    expect(result.unenforceable_rules).toEqual([
      expect.objectContaining({ memory_id: id, reason: expect.stringMatching(/names no command/) }),
    ]);
  });

  it('caps a rule from before trust tracking at a warning', async () => {
    const id = await typeRule('Never run git push --force.', { [TRUST_CONTEXT_KEY]: '' });
    audrey.db
      .prepare('UPDATE episodes SET created_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', id);
    const result = await audrey.beforeAction('git push --force', {
      tool: 'Bash',
      cwd: PROJECT,
      strict: true,
    });
    expect(result.decision).toBe('caution');
    expect(result.warnings.find(warning => warning.evidence_id === id).severity).toBe('medium');
  });

  it('warns about a verified risk and leaves blocking to rules', async () => {
    vi.stubEnv('AUDREY_GUARD_CAUTIONS', 'on');
    const risks = {
      'The build takes ten minutes on this host; start it in the background.': 'npm run build',
      'Running npm install corrupts node_modules on this host.': 'npm install left-pad',
    };
    for (const [content, command] of Object.entries(risks)) {
      const id = await audrey.encode({
        content,
        source: 'told-by-user',
        tags: ['risk'],
        context: { cwd: PROJECT, [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST },
      });
      const proposed = await propose(command);
      expect(proposed.decision).toBe('allowed');
      expect(proposed.context).toContain(id);
    }
  });
});
