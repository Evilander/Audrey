import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize, resolve } from 'node:path';

export interface GuardActionFingerprintInput {
  tool?: string;
  command?: string;
  action: string;
  actionDigest?: string;
  cwd?: string;
  files?: string[];
}

function normalizePathForKey(value: string | undefined, base?: string): string {
  if (!value) return '';
  const resolved = isAbsolute(value) ? value : resolve(base || process.cwd(), value);
  let out = normalize(resolved)
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/');
  try {
    if (existsSync(resolved)) {
      out = normalize(realpathSync(resolved))
        .replace(/^\\\\\?\\/, '')
        .replace(/\\/g, '/');
    }
  } catch {
    // Keep the normalized fallback when realpath is unavailable.
  }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

export function guardActionKey(action: GuardActionFingerprintInput): string {
  const tool = action.tool ?? 'unknown';
  const commandOrAction = action.command ?? action.action;
  // The text goes into the hash as it was given. Its redacted form would give
  // one key to two commands that differ only in what is redacted, and Guard
  // would block the corrected one for the failure of the other.
  // Exact action identity must preserve case and whitespace (including quoted
  // shell arguments). Legacy non-digest keys folded both irreversibly; events
  // normally retain only input hashes, so those keys cannot be safely migrated
  // or used as an exact-match fallback. They remain available as recent failures.
  // Digest-based Autopilot keys retain their existing identity.
  const actionIdentity = action.actionDigest
    ? `digest:${action.actionDigest.trim().toLowerCase()}`
    : commandOrAction;
  const cwd = normalizePathForKey(action.cwd);
  const files = [...(action.files ?? [])]
    .map(file => file.trim())
    .filter(Boolean)
    .map(file => normalizePathForKey(file, cwd || action.cwd))
    .sort()
    .join('\n');
  return createHash('sha256')
    .update([tool.toLowerCase(), actionIdentity, cwd, files].join('\n'))
    .digest('hex');
}
