import { describe, expect, it } from 'vitest';
import { applyRule, compileRule } from '../dist/src/rule-match.js';
import { mcpReadingVerb } from '../dist/src/tool-names.js';

describe('what the name of an MCP tool says', () => {
  it.each([
    'mcp__db__query',
    'mcp__db__execute_sql',
    'mcp__db__run_query',
    'mcp__x__search_and_replace',
    'mcp__x__find_replace',
    'mcp__x__get_or_create_user',
    'mcp__x__getAndDelete',
    'mcp__x__fetch_then_delete',
    'mcp__x__create_issue_and_get',
    'mcp__x__list_purge',
    'mcp__x__eval_get',
    'mcp__x__run_list',
    'mcp__x__call_get',
    'mcp__x__list_users_ban',
    'mcp__x__get_user_block',
    'mcp__x__get_payment_refund',
    'mcp__x__get_charge',
    'mcp__x__fetch_reboot_server',
    'mcp__x__get_order_place',
    'mcp__x__fetch_unpublish',
    'mcp__x__get_rm',
    'mcp__x__list_wipeall',
    'mcp__x__get_overwrite',
    'mcp__x__fetch_reindex',
    'mcp__x__get_frobnicate',
  ])('does not take %s for a look', tool => {
    expect(mcpReadingVerb(tool)).toBeUndefined();
  });

  it.each([
    'mcp__github__get_commit',
    'mcp__github__get_merge_status',
    'mcp__github__get_release_by_tag',
    'mcp__github__pull_request_read',
    'mcp__github__search_code',
    'mcp__vercel__get_deployment_build_logs',
    'mcp__browser__browser_snapshot',
    'mcp__fs__read_text_file',
    'mcp__github__get_commit_comments',
    'mcp__github__list_release_assets',
    'mcp__github__list_workflow_run_artifacts',
    'mcp__github__list_code_scanning_alerts',
    'mcp__db__list_tables',
    'mcp__gmail__get_thread',
  ])('takes %s for a look', tool => {
    expect(mcpReadingVerb(tool)).toBeDefined();
  });

  it('holds a rule against a tool that looks and then changes something', () => {
    const verdict = (rule, tool) =>
      applyRule(compileRule(rule), { tool, action: `${tool}; fields=id` }).outcome;
    expect(verdict('Never delete users', 'mcp__crm__get_and_delete_users')).toBe('blocks');
    expect(verdict('Never delete users', 'mcp__crm__get_users')).toBe('unrelated');
    expect(verdict('Never merge', 'mcp__github__get_merge_status')).toBe('unrelated');
  });

  it('asks about a name with an unknown word only where the rule is about that name', () => {
    const verdict = (rule, tool) =>
      applyRule(compileRule(rule), { tool, action: `${tool}; fields=id` });
    const reboot = 'mcp__x__fetch_reboot_server';
    expect(verdict('Never reboot the server', reboot)).toMatchObject({ outcome: 'asks' });
    expect(verdict('Never delete users', reboot).outcome).toBe('unrelated');
  });
});
