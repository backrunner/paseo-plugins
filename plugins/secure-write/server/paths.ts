import { execFile } from 'node:child_process';
import { lstat, readlink, realpath } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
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
  fileVersion: string | null;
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
  const missing: string[] = [];
  let hops = 0;
  while (true) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        if (++hops > maxSymlinkHops) throw new Error('Too many levels of symbolic links.');
        const parent = await realpath(path.dirname(current));
        current = path.resolve(parent, await readlink(current));
        continue;
      }
      if (missing.length && !info.isDirectory()) {
        throw new Error('A parent of the target path is not a directory.');
      }
      const canonicalPath = path.join(await realpath(current), ...missing);
      return {
        canonicalPath,
        symlinkTarget: hops || canonicalPath !== path.resolve(targetPath) ? canonicalPath : null,
      };
    } catch (error) {
      // lstat each ancestor so a dangling directory link is never treated as a missing folder.
      const parent = path.dirname(current);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function fileVersion(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs, info.mode].join(':');
}

export async function inspectFile(targetPath: string) {
  try {
    const info = await lstat(targetPath, { bigint: true });
    if (!info.isFile() && !info.isDirectory()) {
      throw new Error('Secure Write requires a regular file.');
    }
    return info;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

export function isPathInsideDirectory(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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
  if (!rel) return null;

  const trackedCode = await runGit(
    ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', rel],
    realCwd,
  );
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

  const info = await inspectFile(resolvedPath);
  const isDirectory = info?.isDirectory() ?? false;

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
    fileExists: info !== null,
    isDirectory,
    existingMode: info ? Number(info.mode & 0o777n) : null,
    fileVersion: info ? fileVersion(info) : null,
  };
}
