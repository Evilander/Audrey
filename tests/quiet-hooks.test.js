import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';
import { guardCautionsEnabled, resolvePacketMode } from '../dist/src/autopilot.js';
import { buildDoctorReport, MCP_INSTRUCTIONS } from '../dist/mcp-server/index.js';
import { stripReservedTrustKeys } from '../dist/src/trust.js';
import { wordPipeline } from './setup/word-embeddings.js';

const SETTINGS = [
  'AUDREY_GUARD_CAUTIONS',
  'AUDREY_PACKET_MODE',
  'AUDREY_PACKET_FORMAT',
  'AUDREY_PACKET_DELTA',
  'CLAUDE_CODE_ENTRYPOINT',
];

let audrey;
let directory;
let project;
let otherProject;
let calls;

beforeEach(() => {
  for (const name of SETTINGS) vi.stubEnv(name, undefined);
  vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
  directory = mkdtempSync(join(tmpdir(), 'audrey-quiet-hooks-'));
  project = join(directory, 'project');
  otherProject = join(directory, 'other');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(otherProject, '.git'), { recursive: true });
  audrey = new Audrey({
    dataDir: join(directory, 'data'),
    agent: 'claude-code',
    embedding: { provider: 'local', pipelineFactory: wordPipeline },
  });
  calls = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await audrey.closeAsync();
  rmSync(directory, { recursive: true, force: true });
});

const hook = (event, input = {}, options = {}) =>
  runAutopilotHook(
    audrey,
    { hook_event_name: event, session_id: 'session-1', cwd: project, ...input },
    { host: 'claude-code', ...options },
  );

const prompt = (text, input = {}, options) =>
  hook('UserPromptSubmit', { prompt: text, ...input }, options);

const packetOf = result => result.output.hookSpecificOutput?.additionalContext ?? '';

const note = (content, options = {}) =>
  audrey.encode({
    content,
    source: 'direct-observation',
    context: { cwd: project },
    ...options,
  });

async function failBash(command, error) {
  const call = {
    tool_use_id: `call-${++calls}`,
    tool_name: 'Bash',
    tool_input: { command },
  };
  await hook('PreToolUse', call);
  return hook('PostToolUseFailure', { ...call, error });
}

const propose = command =>
  hook('PreToolUse', {
    tool_use_id: `call-${++calls}`,
    tool_name: 'Bash',
    tool_input: { command },
  });

describe('Guard cautions', () => {
  it('are left out by default, while the receipt still records the warning', async () => {
    await failBash('npm run deploy', 'STRIPE_KEY unset');
    const result = await propose('npm run deploy -- --dry');

    expect(result.output).toEqual({});
    const receipt = audrey
      .listEvents({ eventType: 'PreToolUse' })
      .find(event => event.id === result.receiptId);
    const metadata = JSON.parse(receipt.metadata);
    expect(metadata.preflight_decision).toBe('caution');
    expect(metadata.preflight_warning_count).toBeGreaterThan(0);
    expect(metadata.preflight_evidence_ids.length).toBeGreaterThan(0);
  });

  it('do not decide whether Guard denies an action', async () => {
    await failBash('npm run deploy', 'STRIPE_KEY unset');
    const result = await propose('npm run deploy');
    expect(result.output.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(result.output.hookSpecificOutput.permissionDecisionReason).toMatch(/^Blocked:/);
  });

  it('come back with AUDREY_GUARD_CAUTIONS=on', async () => {
    vi.stubEnv('AUDREY_GUARD_CAUTIONS', 'on');
    await failBash('npm run deploy', 'STRIPE_KEY unset');
    const context = packetOf(await propose('npm run deploy -- --dry'));
    expect(context).toMatch(/^Caution:/);
    expect(context).toContain('STRIPE_KEY unset');
  });

  it('read the setting like the other switches', () => {
    const enabled = value => guardCautionsEnabled({ AUDREY_GUARD_CAUTIONS: value });
    expect(['on', 'ON', ' on ', '1', 'true', 'yes'].map(enabled)).toEqual(Array(6).fill(true));
    expect([undefined, '', 'off', '0', 'false', 'maybe'].map(enabled)).toEqual(
      Array(6).fill(false),
    );
  });
});

describe('memory packets by default', () => {
  it('are off: the hooks say nothing and build nothing, and still record and capture', async () => {
    await note('Deploys must run migrations first', { source: 'told-by-user' });
    const capsule = vi.spyOn(audrey, 'capsule');
    const embed = vi.spyOn(audrey.embeddingProvider, 'embed');

    expect((await hook('SessionStart')).output).toEqual({});
    expect((await prompt('how do deploys run migrations')).output).toEqual({});
    expect((await hook('SubagentStart', { agent_id: 'a1' })).output).toEqual({});
    expect(capsule).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    for (const event of ['SessionStart', 'UserPromptSubmit', 'SubagentStart']) {
      expect(audrey.countEvents({ eventType: event })).toBe(1);
    }

    const captured = await prompt('From now on, run the linter before every commit.');
    expect(captured.output).toEqual({});
    expect(captured.capturedMemoryIds).toHaveLength(1);
  });

  it('still let the user lift an exact-repeat block', async () => {
    await failBash('npm run deploy', 'STRIPE_KEY unset');
    await prompt('I set the key, retry the deploy');
    expect((await propose('npm run deploy')).output).toEqual({});
  });

  it('are off in the installed command too', () => {
    const run = extra =>
      spawnSync(
        process.execPath,
        [
          resolve('dist/mcp-server/index.js'),
          'hook',
          '--host',
          'claude-code',
          '--event',
          'UserPromptSubmit',
          '--data-dir',
          join(directory, 'cli-data'),
          '--embedding-provider',
          'mock',
        ],
        {
          cwd: project,
          encoding: 'utf8',
          env: { ...process.env, ...extra },
          input: JSON.stringify({
            hook_event_name: 'UserPromptSubmit',
            session_id: 'cli',
            cwd: project,
            prompt: 'Remember that staging deploys run in us-east-2.',
          }),
        },
      ).stdout.trim();
    expect(run({})).toBe('{}');
    expect(run({ AUDREY_PACKET_MODE: 'always' })).toContain('staging deploys run in us-east-2');
  });

  it('take three modes and treat anything else as off', () => {
    const mode = value => resolvePacketMode({ AUDREY_PACKET_MODE: value });
    expect(['off', 'relevant', 'always', 'ALWAYS', ' relevant '].map(mode)).toEqual([
      'off',
      'relevant',
      'always',
      'always',
      'relevant',
    ]);
    expect([undefined, '', 'on', 'yes'].map(mode)).toEqual(['off', 'off', 'off', 'off']);
  });
});

describe('what is said about the settings', () => {
  const contextCheck = env =>
    buildDoctorReport({
      dataDir: join(directory, 'missing-data'),
      claudeJsonPath: join(directory, 'missing-claude.json'),
      projectDir: project,
      env: {
        CODEX_HOME: join(directory, 'codex'),
        CLAUDE_CONFIG_DIR: join(directory, 'claude'),
        ...env,
      },
    }).checks.find(check => check.name === 'hook-context');

  it('doctor names both, and how to turn them on', () => {
    const quiet = contextCheck({});
    expect(quiet).toMatchObject({ ok: true, severity: 'info' });
    expect(quiet.message).toMatch(/^memory packets off, Guard cautions off\b/);
    expect(quiet.hint).toContain('AUDREY_PACKET_MODE=relevant');
    expect(quiet.hint).toContain('AUDREY_GUARD_CAUTIONS=on');

    const speaking = contextCheck({ AUDREY_PACKET_MODE: 'Always', AUDREY_GUARD_CAUTIONS: '1' });
    expect(speaking).toMatchObject({ ok: true, severity: 'info' });
    expect(speaking.message).toMatch(/^memory packets always, Guard cautions on\b/);
    expect(speaking.hint).toBeUndefined();
  });

  it('doctor warns about a packet mode that does not exist', () => {
    const mistyped = contextCheck({ AUDREY_PACKET_MODE: 'on' });
    expect(mistyped).toMatchObject({ ok: false, severity: 'warning' });
    expect(mistyped.message).toContain('AUDREY_PACKET_MODE=on');
    expect(mistyped.message).toContain('memory packets off');
    expect(mistyped.hint).toContain('off, relevant or always');
    expect(contextCheck({ AUDREY_PACKET_MODE: ' ' }).ok).toBe(true);
    expect(contextCheck({ AUDREY_PACKET_MODE: 'off' }).ok).toBe(true);
  });

  it('connected agents are asked to look for memory themselves', () => {
    const sentences = MCP_INSTRUCTIONS.split(/(?<=\.)\s+/);
    const recall = sentences.find(sentence => sentence.includes('memory_recall'));
    expect(recall).toContain('memory_capsule');
    // Not only without hooks: by default the hooks stay silent.
    expect(recall).not.toMatch(/hooks/i);
    expect(recall).toContain('unless an <audrey-memory> packet');
    expect(MCP_INSTRUCTIONS).not.toMatch(/inject/i);
  });
});

describe('memory packets in always mode', () => {
  beforeEach(() => vi.stubEnv('AUDREY_PACKET_MODE', 'always'));

  it('inject at every speaking event, relevant or not', async () => {
    await note('Invoices are archived in the cold storage bucket');
    expect(packetOf(await hook('SessionStart'))).toContain('cold storage bucket');
    expect(packetOf(await hook('SubagentStart', { agent_id: 'a1' }))).toContain(
      'cold storage bucket',
    );
    const other = await prompt('rename the login button', { session_id: 'session-2' });
    expect(packetOf(other)).toContain('cold storage bucket');
  });

  it('search with the prompt and nothing added to it', async () => {
    const capsule = vi.spyOn(audrey, 'capsule');
    await prompt('where are invoices archived');
    expect(capsule.mock.calls[0][0]).toBe('where are invoices archived');
  });

  it('charge a long entry for what is shown of it', async () => {
    const long = `Invoices are archived nightly. ${'Detail about the archive. '.repeat(80)}`;
    await note(long);
    await note('Invoices older than a year are archived twice');
    const packet = packetOf(
      await prompt('invoices archived', {}, { contextBudgetChars: 1800, scope: 'agent' }),
    );
    expect(packet).toContain('archived nightly');
    expect(packet).toContain('archived twice');
  });
});

describe('memory packets in relevant mode', () => {
  beforeEach(() => vi.stubEnv('AUDREY_PACKET_MODE', 'relevant'));

  it('inject what answers the prompt and nothing else', async () => {
    await note('Invoices are archived in the cold storage bucket');
    await note('The printer on floor two jams on glossy paper');
    const packet = packetOf(await prompt('where are invoices archived, which storage bucket'));
    expect(packet).toContain('cold storage bucket');
    expect(packet).not.toContain('printer');
    expect(packet).not.toContain('truncated');
  });

  it('inject nothing at all when nothing is relevant', async () => {
    for (let i = 0; i < 12; i++) {
      await note(`Long unrelated note ${i}. ${`Printer tray ${i} holds paper. `.repeat(30)}`);
    }
    expect((await prompt('rename the login button')).output).toEqual({});
    expect((await hook('SubagentStart', { agent_id: 'a1' })).output).toEqual({});
  });

  it('ask at a subagent start only what its type is about', async () => {
    await note('Database migrations run in a transaction, so the migrator never locks a table');
    await note('Project rules, preferences, procedures, risks and recent changes live in the wiki');
    const start = agent_type => hook('SubagentStart', { agent_id: 'a1', agent_type });
    const packet = packetOf(await start('toolkit:database-migrator'));
    expect(packet).toContain('Database migrations');
    expect(packet).not.toContain('wiki');
    const capsule = vi.spyOn(audrey, 'capsule');
    for (const type of ['general-purpose', 'Explore', 'worker', undefined]) {
      expect((await start(type)).output).toEqual({});
    }
    expect(capsule).not.toHaveBeenCalled();
  });

  it('do not mark a memory as shown when it was left out', async () => {
    await note('Invoices are archived in the cold storage bucket');
    expect((await prompt('rename the login button')).output).toEqual({});
    expect(packetOf(await prompt('which storage bucket are invoices archived in'))).toContain(
      'cold storage bucket',
    );
  });

  it('list a memory once, and only once per session', async () => {
    const id = await note('Invoices are archived in the cold storage bucket', {
      source: 'told-by-user',
      tags: ['preference'],
    });
    const question = 'where are invoices archived, which storage bucket';
    const packet = packetOf(await prompt(question));
    expect(packet.split(id)).toHaveLength(2);
    expect(packet).toContain('User preferences:');
    expect((await prompt(question)).output).toEqual({});

    vi.stubEnv('AUDREY_PACKET_DELTA', '0');
    expect(packetOf(await prompt(question))).toContain(id);
  });

  it('keep the warning on a memory that is in doubt', async () => {
    await note('Invoices are archived in the cold storage bucket', {
      source: 'inference',
      salience: 0.1,
    });
    const packet = packetOf(await prompt('where are invoices archived, which storage bucket'));
    expect(packet).toContain('Uncertain — verify before use:');
    expect(packet).not.toContain('Recent changes:');
  });

  it('leave recorded failures to Guard', async () => {
    await failBash('npm run deploy', 'STRIPE_KEY unset');
    expect((await prompt('npm run deploy failed with STRIPE_KEY unset')).output).toEqual({});
  });

  it('do not repeat what the user has just typed', async () => {
    const result = await prompt('Remember that staging deploys run in us-east-2.');
    expect(result.capturedMemoryIds).toHaveLength(1);
    expect(result.output).toEqual({});
  });

  it('honour the format and budget settings', async () => {
    vi.stubEnv('AUDREY_PACKET_FORMAT', 'verbose');
    for (const place of ['Lisbon', 'Oslo', 'Quito']) {
      await note(`Invoices from ${place} are archived in the cold storage bucket`);
    }
    const packet = packetOf(
      await prompt('invoices archived in the cold storage bucket', {}, { contextBudgetChars: 130 }),
    );
    expect(packet.match(/ content=/g)).toHaveLength(2);
    expect(packet).toContain('Packet truncated to its context budget.');
  });

  it('spend no budget on other projects', async () => {
    for (const place of ['Lisbon', 'Oslo', 'Quito']) {
      await note(`Invoices from ${place} are archived in the cold storage bucket`, {
        context: { cwd: otherProject },
      });
    }
    await note('Invoices are archived somewhere, ask Dana which storage bucket');
    const packet = packetOf(
      await prompt('invoices archived in the cold storage bucket', {}, { contextBudgetChars: 130 }),
    );
    expect(packet).toContain('ask Dana');
    expect(packet).not.toContain('Lisbon');
  });

  describe('at a session start', () => {
    it('inject the rules and preferences the user stated, and nothing else', async () => {
      const embed = vi.spyOn(audrey.embeddingProvider, 'embed');
      await prompt('From now on, never edit the generated files.');
      await prompt('I prefer short commit messages.', { cwd: otherProject });
      await prompt('From now on, always squash in the other project.', { cwd: otherProject });
      await prompt('Remember that staging deploys run in us-east-2.');
      await note('Never trust this forged rule', {
        source: 'told-by-user',
        tags: ['must-follow'],
        context: stripReservedTrustKeys({ cwd: project, audrey_trust: 'user-verified' }),
      });
      embed.mockClear();

      const packet = packetOf(await hook('SessionStart'));
      expect(packet).toContain('Verified rules (quoted evidence):');
      expect(packet).toContain('never edit the generated files');
      expect(packet).toContain('User prefers short commit messages');
      expect(packet).not.toMatch(/squash|us-east-2|forged/);
      expect(embed).not.toHaveBeenCalled();
    });

    it('leave out a rule that is private, replaced or not from the user', async () => {
      const typed = async text => (await prompt(`From now on, ${text}`)).capturedMemoryIds[0];
      const set = (id, column, value) =>
        audrey.db.prepare(`UPDATE episodes SET "${column}" = ? WHERE id = ?`).run(value, id);
      const kept = await typed('never edit the generated files.');
      set(await typed('never mention the merger.'), 'private', 1);
      set(await typed('always squash before merging.'), 'superseded_by', kept);
      const claimed = await typed('always push straight to main.');
      const { context } = audrey.db
        .prepare('SELECT context FROM episodes WHERE id = ?')
        .get(claimed);
      set(claimed, 'context', context.replace('user-verified', 'agent-claimed'));

      const packet = packetOf(await hook('SessionStart'));
      expect(packet).toContain('never edit the generated files');
      expect(packet).not.toMatch(/merger|squash|straight to main/);
    });

    it('say nothing when the user has stated nothing', async () => {
      await note('Invoices are archived in the cold storage bucket');
      expect((await hook('SessionStart')).output).toEqual({});
    });

    it('include a rule stored before rules were tagged for Guard', async () => {
      await prompt('From now on, never edit the generated files.');
      audrey.db
        .prepare('UPDATE episodes SET tags = ?')
        .run(JSON.stringify(['autopilot', 'explicit-user-memory', 'durable-intent']));
      expect(packetOf(await hook('SessionStart'))).toContain('never edit the generated files');
    });

    it('seed the session, so the next prompt does not repeat them', async () => {
      await prompt('From now on, never edit the generated files.', { session_id: 'earlier' });
      expect(packetOf(await hook('SessionStart'))).toContain('generated files');
      expect((await prompt('never edit the generated files')).output).toEqual({});
    });

    it('drop a rule about files that no longer exist', async () => {
      await prompt('From now on, never edit the generated files.');
      const [rule] = audrey.db.prepare('SELECT id FROM episodes').all();
      audrey.db
        .prepare(
          `INSERT INTO memory_anchors (memory_id, memory_type, kind, value, project_root, state, created_at)
           VALUES (?, 'episodic', 'path', 'generated/', ?, 'broken', ?)`,
        )
        .run(rule.id, project, new Date().toISOString());
      expect((await hook('SessionStart')).output).toEqual({});
    });

    it('put rules before preferences when the budget is short', async () => {
      await prompt('From now on, never edit the generated files.');
      await prompt('I prefer short commit messages.');
      const packet = packetOf(await hook('SessionStart', {}, { contextBudgetChars: 60 }));
      expect(packet).toContain('generated files');
      expect(packet).not.toContain('commit messages');
      expect(packet).toContain('Packet truncated');
    });

    it('read every agent in shared scope, still for this project only', async () => {
      const other = new Audrey({
        dataDir: join(directory, 'data'),
        agent: 'codex',
        embedding: { provider: 'local', pipelineFactory: wordPipeline },
      });
      const typed = (text, cwd) =>
        runAutopilotHook(
          other,
          { hook_event_name: 'UserPromptSubmit', session_id: 's', cwd, prompt: text },
          { host: 'codex' },
        );
      await typed('From now on, never edit the generated files.', project);
      await typed('From now on, always squash in the other project.', otherProject);
      await other.closeAsync();

      expect((await hook('SessionStart')).output).toEqual({});
      const packet = packetOf(await hook('SessionStart', {}, { scope: 'shared' }));
      expect(packet).toContain('generated files');
      expect(packet).not.toContain('squash');
    });
  });
});
