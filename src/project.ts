/**
 * Project identity for scoping memory signals.
 *
 * A "project" is the git repository containing a working directory (falling
 * back to the directory itself when no .git is found). Namespaces hash the
 * canonical root so paths never leak into stored context values. Linked
 * worktrees resolve to their shared repository root rather than their own
 * checkout, so must-follow rules, failure streaks, and project facts learned
 * in one worktree surface in its siblings.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function canonicalDirectory(value: string): string {
  const absolute = resolve(value);
  try {
    // A macOS disk usually ignores case, and only the native call returns the
    // spelling on disk. Without it, ~/Projects/app and ~/projects/app hash to
    // two projects.
    const real =
      process.platform === 'darwin' ? realpathSync.native(absolute) : realpathSync(absolute);
    return real.replace(/^\\\\\?\\/, '');
  } catch {
    return absolute;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const GITDIR_POINTER_PATTERN = /^gitdir:\s*(.+?)\s*$/;

/**
 * A worktree's `.git` is a file containing `gitdir: <path to
 * .git/worktrees/<name>>` rather than a directory, so it resolves to a
 * different path per worktree unless unwound back to the shared `.git` all
 * worktrees of one repository point into. Returns undefined — falling back
 * to today's per-worktree behavior — on anything unparseable: a malformed
 * pointer file, one whose target no longer exists, or a plain (non-worktree)
 * gitdir pointer with no `worktrees/<name>` segment to unwind.
 */
function resolveWorktreeCommonDir(gitFilePath: string, worktreeDir: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(gitFilePath, 'utf8');
  } catch {
    return undefined;
  }

  const pointer = raw
    .split(/\r?\n/)
    .map(line => line.match(GITDIR_POINTER_PATTERN)?.[1])
    .find((match): match is string => Boolean(match));
  if (!pointer) return undefined;

  // Windows git writes backslash separators; normalize before resolving, or
  // POSIX path.resolve treats the whole pointer as a single literal segment.
  const pointerPath = pointer.replace(/\\/g, '/');
  // A drive-qualified pointer is absolute even when the running platform's
  // isAbsolute says otherwise. posix.isAbsolute('C:/repo/.git') is false, so
  // without this the pointer gets joined onto the worktree directory and
  // resolves to a concatenated path that never existed. Such a pointer is
  // still unresolvable on a POSIX host — a drive letter has no meaning
  // there — but it should fail by not existing, not by silently becoming a
  // different path.
  const driveQualified = /^[A-Za-z]:\//.test(pointerPath);
  const gitDir =
    isAbsolute(pointerPath) || driveQualified ? pointerPath : resolve(worktreeDir, pointerPath);
  if (!existsSync(gitDir)) return undefined;

  const normalized = gitDir.replace(/\\/g, '/');
  const worktreesIndex = normalized.lastIndexOf('/worktrees/');
  if (worktreesIndex === -1) return undefined;
  return normalized.slice(0, worktreesIndex);
}

export function projectRoot(cwd: string): string {
  let current = canonicalDirectory(cwd);
  while (true) {
    const gitPath = join(current, '.git');
    if (existsSync(gitPath)) {
      if (isDirectory(gitPath)) return current;
      const commonDir = resolveWorktreeCommonDir(gitPath, current);
      return commonDir ? canonicalDirectory(dirname(commonDir)) : current;
    }
    const parent = dirname(current);
    if (parent === current) return canonicalDirectory(cwd);
    current = parent;
  }
}

export function projectNamespace(cwd: string): string {
  const root = projectRoot(cwd).replace(/\\/g, '/');
  const stableRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  return `project:${sha256(stableRoot)}`;
}

/**
 * Makes a relative directory absolute, and reads a leading ~ as the home
 * directory, as a shell would have. A path that is absolute on another
 * platform is returned unchanged: joining it onto a local directory would turn
 * it into a different path.
 */
export function absoluteDirectory(value: string, base = process.cwd()): string {
  // join, not text replacement: on Windows the home directory uses backslashes.
  const path = /^~(?=$|[\\/])/.test(value) ? join(homedir(), value.slice(1)) : value;
  return isAbsolute(path) || win32.isAbsolute(path) ? path : resolve(base, path);
}

/**
 * The directory a client's request is about: the one it names, else the
 * project its server was started for. A host that starts the server at the
 * filesystem root has no project.
 */
export function requestDirectory(
  cwd: string | undefined,
  projectDir: string | undefined,
): string | undefined {
  if (cwd?.trim()) return absoluteDirectory(cwd, projectDir);
  return projectDir && dirname(projectDir) !== projectDir ? projectDir : undefined;
}

/**
 * Namespace of a directory that was recorded earlier or named by a client.
 * '.' and, on macOS or Linux, 'B:\\work' resolve inside whatever directory is
 * current, so hashing them as they stand would match every project in turn.
 * They identify no project here.
 */
export function recordedNamespace(cwd: string): string | undefined {
  return isAbsolute(cwd) ? projectNamespace(cwd) : undefined;
}

/** Physical checkout root, kept separate from the shared worktree identity. */
export function checkoutRoot(cwd: string): string {
  let current = canonicalDirectory(cwd);
  while (true) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return canonicalDirectory(cwd);
    current = parent;
  }
}

/**
 * Namespace lookups walk the filesystem (realpath + .git discovery), so batch
 * callers should reuse one cache per operation instead of recomputing for
 * every event row.
 */
export function namespaceMatcher(cwd: string): (candidate: string) => boolean {
  const target = projectNamespace(cwd);
  const cache = new Map<string, boolean>();
  return (candidate: string) => {
    let match = cache.get(candidate);
    if (match === undefined) {
      match = recordedNamespace(candidate) === target;
      cache.set(candidate, match);
    }
    return match;
  };
}
