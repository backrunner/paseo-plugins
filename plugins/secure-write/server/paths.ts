import { execFile } from 'node:child_process';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GitWarning, SensitivePathKind } from '../shared/contracts';

export interface InspectedTargetPath {
  requestedPath: string;
  expandedPath: string;
  resolvedPath: string;
  displayPath: string;
  realCwd: string;
  symlinkTarget: string | null;
  outsideWorkspace: boolean;
  sensitivePathKind: SensitivePathKind;
  gitWarning: GitWarning;
  fileExists: boolean;
  isDirectory: boolean;
  existingMode: number | null;
}

export function expandUserPath(rawPath: string, cwd: string, homedir = os.homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homedir, trimmed.slice(2));
  }
  return path.resolve(cwd, trimmed);
}

/**
 * Resolves a path to its canonical real path even when leaf segments do not yet exist.
 * Handles existing symlinks (including dangling symlinks) so workspace boundary checks
 * cannot be bypassed with symlinks pointing outside `cwd`.
 */
export async function resolveCanonicalPath(
  targetPath: string,
  maxSymlinkHops = 16,
): Promise<{ canonicalPath: string; symlinkTarget: string | null }> {
  let current = path.resolve(targetPath);
  let firstSymlinkTarget: string | null = null;

  for (let hop = 0; hop < maxSymlinkHops; hop++) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        const link = await readlink(current);
        const next = path.resolve(path.dirname(current), link);
        if (firstSymlinkTarget === null) {
          firstSymlinkTarget = next;
        }
        current = next;
        continue;
      }
      const real = await realpath(current);
      return {
        canonicalPath: real,
        symlinkTarget: firstSymlinkTarget ? real : null,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      // Walk up until we find an existing ancestor to canonicalize.
      const missingSegments: string[] = [];
      let cursor = current;
      while (true) {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          return {
            canonicalPath: path.join(cursor, ...missingSegments),
            symlinkTarget: firstSymlinkTarget,
          };
        }
        missingSegments.unshift(path.basename(cursor));
        cursor = parent;
        try {
          const realAncestor = await realpath(cursor);
          const resolved = path.join(realAncestor, ...missingSegments);
          return {
            canonicalPath: resolved,
            symlinkTarget: firstSymlinkTarget ? resolved : null,
          };
        } catch (ancestorError) {
          const ancestorCode = (ancestorError as NodeJS.ErrnoException).code;
          if (ancestorCode !== 'ENOENT' && ancestorCode !== 'ENOTDIR') {
            throw ancestorError;
          }
        }
      }
    }
  }

  throw new Error(`Too many levels of symbolic links while resolving "${targetPath}".`);
}

export function isPathInsideDirectory(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const SHELL_PROFILE_BASENAMES = new Set([
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.cshrc',
  '.tcshrc',
]);

const SYSTEM_DIR_PREFIXES = [
  '/etc/',
  '/private/etc/',
  '/usr/',
  '/bin/',
  '/sbin/',
  '/System/',
  '/Library/',
  '/boot/',
  '/proc/',
  '/sys/',
];

export function classifySensitivePath(
  canonicalPath: string,
  homedir = os.homedir(),
): SensitivePathKind {
  const normalized = canonicalPath.split(path.sep).join('/');
  const normalizedHome = homedir.split(path.sep).join('/').replace(/\/+$/, '');

  if (normalized.includes('/.git/') || normalized.endsWith('/.git')) {
    return 'git-internal';
  }

  if (
    normalizedHome &&
    (normalized === `${normalizedHome}/.ssh` || normalized.startsWith(`${normalizedHome}/.ssh/`))
  ) {
    return 'ssh';
  }

  const base = path.posix.basename(normalized);
  if (SHELL_PROFILE_BASENAMES.has(base) || normalized.endsWith('/.config/fish/config.fish')) {
    return 'shell-profile';
  }

  for (const prefix of SYSTEM_DIR_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      return 'system-dir';
    }
  }

  return null;
}

export function formatDisplayPath(
  canonicalPath: string,
  realCwd: string,
  outsideWorkspace: boolean,
  homedir = os.homedir(),
): string {
  if (!outsideWorkspace) {
    const rel = path.relative(realCwd, canonicalPath);
    return rel || '.';
  }
  const normalizedHome = path.resolve(homedir);
  if (
    canonicalPath === normalizedHome ||
    canonicalPath.startsWith(`${normalizedHome}${path.sep}`)
  ) {
    return `~${canonicalPath.slice(normalizedHome.length)}`;
  }
  return canonicalPath;
}

function runGit(args: string[], cwd: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 1500, windowsHide: true }, (error) => {
      if (!error) {
        resolve(0);
        return;
      }
      const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
      resolve(typeof code === 'number' ? code : null);
    });
  });
}

export async function detectGitWarning(
  canonicalPath: string,
  realCwd: string,
  outsideWorkspace: boolean,
): Promise<GitWarning> {
  if (outsideWorkspace) return null;
  const rel = path.relative(realCwd, canonicalPath);
  if (!rel || rel.startsWith('..')) return null;

  const trackedCode = await runGit(['ls-files', '--error-unmatch', '--', rel], realCwd);
  if (trackedCode === 0) return 'tracked';

  const ignoreCode = await runGit(['check-ignore', '-q', '--', rel], realCwd);
  if (ignoreCode === 1) return 'not-ignored';

  return null;
}

export async function inspectTargetPath(
  requestedPath: string,
  cwd: string,
  options?: { homedir?: string; skipGitCheck?: boolean },
): Promise<InspectedTargetPath> {
  if (requestedPath.includes('\0')) {
    throw new Error('Target path must not contain null bytes.');
  }

  const homedir = options?.homedir ?? os.homedir();
  const realHome = (await resolveCanonicalPath(homedir)).canonicalPath;
  const realCwd = (await resolveCanonicalPath(cwd)).canonicalPath;
  const expandedPath = expandUserPath(requestedPath, realCwd, homedir);
  const { canonicalPath: resolvedPath, symlinkTarget } = await resolveCanonicalPath(expandedPath);

  const outsideWorkspace = !isPathInsideDirectory(resolvedPath, realCwd);
  const sensitivePathKind =
    classifySensitivePath(resolvedPath, homedir) ?? classifySensitivePath(resolvedPath, realHome);

  let fileExists = false;
  let isDirectory = false;
  let existingMode: number | null = null;
  try {
    const info = await stat(resolvedPath);
    fileExists = true;
    isDirectory = info.isDirectory();
    existingMode = info.mode & 0o777;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error;
    }
  }

  const displayPath = formatDisplayPath(resolvedPath, realCwd, outsideWorkspace, realHome);
  const gitWarning =
    options?.skipGitCheck || isDirectory
      ? null
      : await detectGitWarning(resolvedPath, realCwd, outsideWorkspace);

  return {
    requestedPath,
    expandedPath,
    resolvedPath,
    displayPath,
    realCwd,
    symlinkTarget,
    outsideWorkspace,
    sensitivePathKind,
    gitWarning,
    fileExists,
    isDirectory,
    existingMode,
  };
}
