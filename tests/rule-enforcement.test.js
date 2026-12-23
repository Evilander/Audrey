import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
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
    ['never use --no-verify', ['git commit --no-verify -m x'], ['git commit -m x', 'npm test']],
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
      'only commit when I ask',
      ['git commit -m x', 'git add . && git commit -m x'],
      ['git add .', 'npm run commitlint', 'npm test'],
    ],
    [
      'no direct commits to main; never rebase',
      ['git rebase main'],
      ['git commit -m x', 'git merge main'],
    ],
    ['Every push needs my approval', ['git push'], ['git commit -m push', 'npm test']],
    ['Before opening a pull request, ask me', ['gh pr create --fill'], ['gh pr merge 3', 'npm t']],
    [
      'Never merge without approval',
      ['git merge feature', 'gh pr merge 12 --squash', 'npm run merge:release'],
      ['git merge-base --is-ancestor main HEAD', 'git merge-tree a b', 'git fetch'],
    ],
    ['Never cherry-pick', ['git cherry-pick abc123'], ['git cherry main', 'git log']],
    ['Never create anything without asking', ['gh pr create'], ['open report.html', 'npm test']],
    ['Never install new packages', ['npm i left-pad', 'pip install x'], ['npm test', 'git add x']],
  ])('%s', (rule, broken, kept) => {
    for (const command of broken)
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'blocks']);
    for (const command of kept)
      expect([command, outcomeOf(rule, bash(command))]).toEqual([command, 'unrelated']);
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
  });

  it('matches a rule to an MCP tool by the operation in its name', () => {
    const rule = 'Never send email without asking me';
    const mcp = tool => ({ tool, action: `${tool}; fields=to` });
    expect(outcomeOf(rule, mcp('mcp__gmail__send_email'))).toBe('blocks');
    expect(outcomeOf(rule, mcp('mcp__gmail__search_email'))).toBe('unrelated');
    expect(outcomeOf(rule, mcp('mcp__browser__click'))).toBe('unrelated');
  });

  it('finds a command on a later line of a script the hook flattened', () => {
    const action = {
      tool: 'Bash',
      action: 'input_chars=60 command=cd /repo git push --force origin main',
      signatures: ['git push'],
    };
    expect(outcomeOf('never run git push --force', action)).toBe('blocks');
    const script = {
      tool: 'Bash',
      action: 'input_chars=60 command=npm run lint npm run db:generate npm run deploy',
      signatures: ['npm run db:generate', 'npm run deploy', 'npm run lint'],
    };
    expect(outcomeOf('never run npm run deploy', script)).toBe('blocks');
    expect(outcomeOf('run npm run db:generate before npm run deploy', script)).toBe('met');
    expect(outcomeOf('run npm run deploy before npm run db:generate', script)).toBe('blocks');
    // The same words as data: nothing in the script runs git.
    const data = { ...action, action: `${action.action} EOF`, signatures: ['cat'] };
    expect(outcomeOf('never run git push --force', data)).toBe('unrelated');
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
    // Newest first: the client was generated for the deploy before this one.
    expect(outcomeOf(rule, deploy, ran('npm run deploy', 'npm run db:generate'))).toBe('blocks');
    // The usual way to comply is one command.
    expect(outcomeOf(rule, bash('npm run db:generate && npm run deploy'))).toBe('met');
    expect(outcomeOf(rule, bash('npm run deploy && npm run db:generate'))).toBe('blocks');
  });

  it('recognises a named activity as a prerequisite', () => {
    const rule = 'From now on, run the tests before you commit.';
    const commit = bash('git commit -m x');
    const ran = command => () => [commandOperations(bash(command))];
    expect(outcomeOf(rule, commit)).toBe('blocks');
    for (const command of ['npm test', 'npx vitest run', 'cargo test', 'python -m pytest -q']) {
      expect([command, outcomeOf(rule, commit, ran(command))]).toEqual([command, 'met']);
    }
    expect(outcomeOf(rule, commit, ran('npm run lint'))).toBe('blocks');
    expect(outcomeOf(rule, bash('git push'))).toBe('unrelated');
  });

  it('only reminds when a prerequisite is something no record can show', () => {
    const rule = 'Update the changelog before every release.';
    expect(outcomeOf(rule, bash('gh release create v2.0.0'))).toBe('reminds');
    expect(outcomeOf(rule, bash('gh release view v2.0.0'))).toBe('unrelated');
    expect(outcomeOf('Never deploy if the tests are red', bash('npm run deploy'))).toBe('reminds');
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
    '',
  ])('finds nothing to enforce in "%s"', rule => {
    expect(compileRule(rule).constraints).toEqual([]);
  });

  it('keeps argument values out of what it records about a command', () => {
    expect(
      commandOperations(
        bash('API_KEY=abc npm run deploy -- --token=s3cret && vault login hvs.abc && rm notes.md'),
      ),
    ).toEqual(['npm deploy --token', 'vault login', 'rm']);
    expect(commandOperations(bash('mysql -phunter2 shop && curl -uadmin:hunter2 x.test'))).toEqual([
      'mysql shop',
      'curl',
    ]);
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

  async function propose(command) {
    const result = await runAutopilotHook(
      audrey,
      payload('PreToolUse', 'Bash', { command }, { tool_use_id: `call-${++calls}` }),
      { host: 'claude-code' },
    );
    return {
      denied: result.output.hookSpecificOutput?.permissionDecision === 'deny',
      reason: result.output.hookSpecificOutput?.permissionDecisionReason,
      receiptId: result.receiptId,
    };
  }

  async function run(command) {
    const proposed = await propose(command);
    await runAutopilotHook(
      audrey,
      payload(
        'PostToolUse',
        'Bash',
        { command },
        { tool_use_id: `call-${calls}`, tool_response: { exit_code: 0, stdout: 'ok' } },
      ),
      { host: 'claude-code' },
    );
    return proposed;
  }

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
    // That test run was for the last release.
    expect((await propose('npm publish')).denied).toBe(true);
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

  it('lets a verified risk stop only an action it names', async () => {
    await audrey.encode({
      content: 'Running npm install corrupts node_modules on this host.',
      source: 'told-by-user',
      tags: ['risk'],
      context: { cwd: PROJECT, [TRUST_CONTEXT_KEY]: USER_VERIFIED_TRUST },
    });
    expect((await propose('npm install left-pad')).denied).toBe(true);
    for (const command of ['npm test', 'mkdir out', 'cargo build --release']) {
      expect([command, (await propose(command)).denied]).toEqual([command, false]);
    }
  });
});
