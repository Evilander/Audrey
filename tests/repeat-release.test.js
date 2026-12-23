import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Audrey, MemoryController, runAutopilotHook } from '../dist/src/index.js';

const TEST_DIR = './test-repeat-release-data';
const PROJECT = resolve(TEST_DIR, 'project');
const OTHER_PROJECT = resolve(TEST_DIR, 'other-project');

describe('releasing an exact-repeat block', () => {
  let audrey;
  let calls;

  beforeEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
    for (const project of [PROJECT, OTHER_PROJECT]) {
      mkdirSync(join(project, '.git'), { recursive: true });
      mkdirSync(join(project, 'packages', 'app'), { recursive: true });
    }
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

  function hook(event, tool, input, extra = {}, { store = audrey, host = 'claude-code' } = {}) {
    return runAutopilotHook(
      store,
      {
        hook_event_name: event,
        session_id: 'session-1',
        cwd: PROJECT,
        tool_name: tool,
        tool_input: input,
        ...extra,
      },
      { host },
    );
  }

  /** One tool call as the host reports it: the check, then its outcome. */
  async function call(tool, input, { error, response, options, ...extra } = {}) {
    const id = { tool_use_id: `call-${++calls}`, ...extra };
    const before = await hook('PreToolUse', tool, input, id, options);
    if (before.output.hookSpecificOutput?.permissionDecision === 'deny') return before;
    if (error) {
      await hook('PostToolUseFailure', tool, input, { ...id, error }, options);
    } else {
      const tool_response = response ?? { exit_code: 0, stdout: 'ok' };
      await hook('PostToolUse', tool, input, { ...id, tool_response }, options);
    }
    return before;
  }

  const runTests = extra => call('Bash', { command: 'npm test' }, extra);
  const failTests = extra => runTests({ error: 'expected 2 to be 3', ...extra });
  const editSource = extra =>
    call(
      'Edit',
      { file_path: join(PROJECT, 'src/sum.js'), old_string: 'a', new_string: 'b' },
      extra,
    );

  const decisionOf = result => result.output.hookSpecificOutput?.permissionDecision ?? 'allowed';
  const proposeTests = async extra =>
    hook(
      'PreToolUse',
      'Bash',
      { command: 'npm test' },
      { tool_use_id: `ask-${++calls}`, ...extra },
    );

  it('allows the same command again after a file edit', async () => {
    await failTests();
    await editSource();
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('denies a repeat when nothing happened in between and says what releases it', async () => {
    await failTests();
    const repeat = await proposeTests();
    expect(decisionOf(repeat)).toBe('deny');
    const reason = repeat.output.hookSpecificOutput.permissionDecisionReason;
    expect(reason).toMatch(/this exact Bash action failed before/i);
    expect(reason).toMatch(/nothing recorded in this project since/i);
    expect(reason).toMatch(/edit a file/i);
    expect(reason).toMatch(/command that changes something/i);
    expect(reason).toMatch(/ask for a retry/i);
  });

  it.each([
    ['Write', { file_path: join(PROJECT, 'src/new.js'), content: 'x' }],
    ['MultiEdit', { edits: [{ file_path: join(PROJECT, 'a.js'), old_string: 'a' }] }],
    ['NotebookEdit', { notebook_path: join(PROJECT, 'a.ipynb'), new_source: 'x' }],
  ])('counts %s as a change', async (tool, input) => {
    await failTests();
    await call(tool, input);
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('counts a Codex patch whose outcome the host did not report', async () => {
    const options = { host: 'codex' };
    await failTests({ options });
    await call(
      'apply_patch',
      { command: '*** Begin Patch\n*** Update File: src/sum.js\n-a\n+b\n*** End Patch' },
      { response: 'Done!', options },
    );
    const patch = audrey.listEvents({ eventType: 'PostToolUse', toolName: 'apply_patch' })[0];
    expect(patch.outcome).toBe('unknown');
    const repeat = await hook(
      'PreToolUse',
      'Bash',
      { command: 'npm test' },
      { tool_use_id: 'codex-repeat' },
      options,
    );
    expect(decisionOf(repeat)).toBe('allowed');
  });

  it('counts a state-changing command, whatever its exit status says', async () => {
    await failTests();
    await call('Bash', { command: 'npm install left-pad' });
    expect(decisionOf(await proposeTests())).toBe('allowed');

    // The exit status is the last command's. The fix ran; the grep found nothing.
    await failTests();
    expect(decisionOf(await proposeTests())).toBe('deny');
    await call('Bash', { command: 'python3 fix.py; grep -c TODO src/sum.js' }, { error: 'exit 1' });
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('does not count looking around as a change', async () => {
    await failTests();
    await call('Bash', { command: 'git status --short' });
    await call('Bash', { command: 'grep -rn "sum" src/' });
    await call('Bash', { command: 'cat src/missing.js' }, { error: 'No such file or directory' });
    expect(decisionOf(await proposeTests())).toBe('deny');
  });

  it('does not count an edit that failed', async () => {
    await failTests();
    await editSource({ error: 'String to replace not found in file.' });
    expect(decisionOf(await proposeTests())).toBe('deny');
  });

  it('counts changes anywhere in the same project and nowhere else', async () => {
    const installIn = cwd => call('Bash', { command: 'npm install left-pad' }, { cwd });
    await failTests();
    await installIn(OTHER_PROJECT);
    expect(decisionOf(await proposeTests())).toBe('deny');
    await installIn(join(PROJECT, 'packages', 'app'));
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('judges an edit by the project of the file, not by where the agent stands', async () => {
    const editFile = (file_path, extra) =>
      call('Edit', { file_path, old_string: 'a', new_string: 'b' }, extra);
    await failTests();
    await editFile(join(OTHER_PROJECT, 'src/sum.js'));
    await editFile(resolve(TEST_DIR, 'notes.md'));
    expect(decisionOf(await proposeTests())).toBe('deny');
    // The folder of the edited file does not exist yet.
    await editFile(join(PROJECT, 'src/new/sum.js'), { cwd: OTHER_PROJECT });
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('stops two failing commands from releasing each other forever', async () => {
    const failLint = () => call('Bash', { command: 'npm run lint' }, { error: 'exit 1' });
    const decisions = [];
    for (let round = 0; round < 4; round++) {
      decisions.push(decisionOf(await failTests()), decisionOf(await failLint()));
    }
    // The first failure of the other command may have changed something.
    expect(decisions.slice(0, 4)).toEqual(['allowed', 'allowed', 'allowed', 'allowed']);
    expect(decisions.slice(4)).toEqual(['deny', 'deny', 'deny', 'deny']);
    await editSource();
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('denies again when the retry fails and nothing has changed since that retry', async () => {
    await failTests();
    await editSource();
    expect(decisionOf(await failTests())).toBe('allowed');
    expect(decisionOf(await proposeTests())).toBe('deny');
    await editSource();
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('counts a change made by another session or another agent', async () => {
    await failTests();
    await editSource({ session_id: 'session-2' });
    expect(decisionOf(await proposeTests())).toBe('allowed');

    await failTests();
    const codex = new Audrey({
      dataDir: TEST_DIR,
      agent: 'codex',
      embedding: { provider: 'mock', dimensions: 8 },
    });
    try {
      await editSource({ options: { store: codex, host: 'codex' } });
    } finally {
      await codex.closeAsync();
    }
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('counts an edit that landed while the failing command was still running', async () => {
    const run = { tool_use_id: 'slow-run' };
    await hook('PreToolUse', 'Bash', { command: 'npm test' }, run);
    await editSource();
    await hook('PostToolUseFailure', 'Bash', { command: 'npm test' }, { ...run, error: 'boom' });
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it('judges an MCP call by what else its own server did', async () => {
    const click = ['mcp__browser__click', { target: 'Next' }];
    const propose = () =>
      hook('PreToolUse', click[0], click[1], { tool_use_id: `click-${++calls}` });

    await call(...click, { error: 'no element matches' });
    await call('mcp__calendar__list_events', { day: 'today' });
    expect(decisionOf(await propose())).toBe('deny');
    await call('mcp__browser__navigate', { url: 'http://localhost:3000' });
    expect(decisionOf(await propose())).toBe('allowed');
  });

  it.each([
    'mcp__ide__executeCode',
    'mcp__fs__writeFile',
    'mcp__fs__save_file',
    'mcp__vscode__applyEdits',
    'mcp__x__set_env_var',
    'mcp__x__start_server',
    'mcp__serena__insert_after_symbol',
    'mcp__github__update_issue_list',
  ])('counts a successful %s call as a change', async tool => {
    await failTests();
    await call(tool, { value: 'refused' }, { error: 'refused' });
    expect(decisionOf(await proposeTests())).toBe('deny');
    await call(tool, { value: 'accepted' });
    expect(decisionOf(await proposeTests())).toBe('allowed');
  });

  it.each([
    'mcp__github__get_file_contents',
    'mcp__github__issue_read',
    'mcp__github__github_search_code',
    'mcp__fs__listDirectory',
    'mcp__playwright__browser_snapshot',
  ])('does not count %s, which only reads', async tool => {
    await failTests();
    await call(tool, { value: 'x' });
    expect(decisionOf(await proposeTests())).toBe('deny');
  });

  it('records what released the block and lets the outcome be closed normally', async () => {
    const controller = new MemoryController(audrey);
    const action = {
      tool: 'Bash',
      action: 'npm run build',
      command: 'npm run build',
      cwd: PROJECT,
    };
    await controller.beforeAction(action);
    await controller.afterAction({ action, outcome: 'failed', errorSummary: 'missing export' });
    expect((await controller.beforeAction(action)).decision).toBe('block');

    const edit = audrey.observeTool({
      event: 'PostToolUse',
      tool: 'Edit',
      outcome: 'succeeded',
      cwd: PROJECT,
    });
    const released = await controller.beforeAction(action);
    expect(released.decision).not.toBe('block');
    expect(released.summary).toMatch(/failed before.*changed since/i);
    expect(released.evidenceIds).toContain(edit.event.id);
    const receipt = audrey.db
      .prepare('SELECT metadata FROM memory_events WHERE id = ?')
      .get(released.preflightEventId);
    expect(JSON.parse(receipt.metadata)).toMatchObject({
      exact_repeat_failure_block: false,
      exact_failure_released_by: edit.event.id,
    });

    expect(
      audrey.afterAction({ receiptId: released.preflightEventId, outcome: 'succeeded' }).outcome,
    ).toBe('succeeded');
    expect((await controller.beforeAction(action)).summary).toMatch(/succeeded since/i);
  });

  it('does not count a read-only command recorded through the receipt API', async () => {
    const options = { tool: 'Bash', cwd: PROJECT, includeCapsule: false };
    const record = async (action, outcome) => {
      const before = await audrey.beforeAction(action, options);
      audrey.afterAction({ receiptId: before.receipt_id, outcome, errorSummary: 'reported' });
    };
    await record('npm test', 'failed');
    await record('git status --short', 'succeeded');
    expect((await audrey.beforeAction('npm test', options)).decision).toBe('block');
    await record('npm install left-pad', 'succeeded');
    expect((await audrey.beforeAction('npm test', options)).decision).not.toBe('block');
  });

  it('looks for a change only when there is a failure to release', async () => {
    const prepare = audrey.db.prepare.bind(audrey.db);
    let lookups = 0;
    audrey.db.prepare = sql => {
      if (sql.includes('latest_change')) lookups += 1;
      return prepare(sql);
    };
    await runTests();
    await editSource();
    expect(lookups).toBe(0);
    await failTests();
    await proposeTests();
    expect(lookups).toBe(1);
  });
});
