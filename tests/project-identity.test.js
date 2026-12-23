import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Audrey, runAutopilotHook } from '../dist/src/index.js';
import { projectNamespace } from '../dist/src/project.js';

const NOTE = 'Billing migrations run with pnpm db:migrate:staging before every deploy.';

describe('project identity', () => {
  let root;
  let project;
  let audrey;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'audrey-identity-'));
    project = join(root, 'project-a');
    mkdirSync(join(project, '.git'), { recursive: true });
    audrey = new Audrey({
      dataDir: join(root, 'store'),
      agent: 'claude-code',
      embedding: { provider: 'mock', dimensions: 64 },
    });
  });

  afterEach(async () => {
    await audrey.closeAsync();
    rmSync(root, { recursive: true, force: true });
  });

  it('is the same for every spelling of a directory on a case-insensitive disk', ({ skip }) => {
    const other = join(root, 'PROJECT-A');
    if (!existsSync(other)) skip();
    expect(projectNamespace(other)).toBe(projectNamespace(project));
  });

  // A drive path is absolute on Windows, where it names a real directory.
  it.each(process.platform === 'win32' ? ['.'] : ['.', 'B:\\projects\\other'])(
    'does not match a stored directory of %s to the current project',
    async cwd => {
      await audrey.encode({ content: NOTE, source: 'direct-observation', context: { cwd } });
      audrey.db
        .prepare(
          `INSERT INTO memory_events (
             id, event_type, source, actor_agent, tool_name, outcome, error_summary, cwd, created_at
           ) VALUES ('01EVENT', 'PostToolUseFailure', 'test', 'claude-code', 'Bash', 'failed', ?, ?, ?)`,
        )
        .run('failure from elsewhere', cwd, new Date().toISOString());

      const result = await runAutopilotHook(
        audrey,
        {
          hook_event_name: 'UserPromptSubmit',
          session_id: 'identity',
          cwd: process.cwd(),
          prompt: NOTE,
        },
        { host: 'claude-code' },
      );
      expect(result.output.hookSpecificOutput?.additionalContext ?? '').not.toContain(
        'pnpm db:migrate:staging',
      );
      expect(audrey.recentFailures({ cwd: process.cwd() })).toEqual([]);
    },
  );

  it('records a relative event directory as an absolute one', () => {
    const { event } = audrey.observeTool({ event: 'PostToolUse', tool: 'Bash', cwd: '.' });
    expect(event.cwd).toBe(process.cwd());
  });
});
