import { describe, expect, it } from 'vitest';
import { isReadOnlyShellAction } from '../dist/src/rule-match.js';
import { profileShellCommand } from '../dist/src/shell-command.js';

const POWERSHELL = [
  'ls "C:\\temp\\"; Remove-Item x; ls "b"',
  'ls | where {Remove-Item x}',
  'ls <# x #> ; ri x',
  'ls',
];

describe('a command that PowerShell runs', () => {
  it.each(POWERSHELL)('is never taken as read-only: %j', command => {
    for (const tool of ['PowerShell', 'powershell', 'pwsh', 'powershell.exe']) {
      expect(profileShellCommand(command, { tool }).readOnly).toBe(false);
    }
    expect(isReadOnlyShellAction({ tool: 'PowerShell', action: command, command })).toBe(false);
  });

  it('keeps its signatures', () => {
    expect(profileShellCommand('git status', { tool: 'pwsh' }).signatures).toEqual(['git status']);
  });

  it('leaves the same words alone in a POSIX shell', () => {
    for (const tool of ['Bash', 'zsh', 'shell', undefined]) {
      expect(profileShellCommand('git status', { tool }).readOnly).toBe(true);
    }
    expect(isReadOnlyShellAction({ tool: 'Bash', action: 'ls', command: 'ls' })).toBe(true);
  });
});
