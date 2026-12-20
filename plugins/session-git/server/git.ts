import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export type GitCheckout =
  | { kind: 'directory'; cwd: string }
  | {
      kind: 'main' | 'linked';
      cwd: string;
      root: string;
      commonDir: string;
      branch: string | null;
      commit: string | null;
    };

export interface WorktreeEntry {
  root: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  locked: boolean;
  isMain: boolean;
}

export function normalizeComparePath(input: string): string {
  const normalized = normalize(resolve(input));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isSamePath(a: string, b: string): boolean {
  return normalizeComparePath(a) === normalizeComparePath(b);
}

export function isSameOrInside(candidate: string, parent: string): boolean {
  const rel = relative(normalizeComparePath(parent), normalizeComparePath(candidate));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

export async function canonicalizePath(
  input: string,
  cache?: Map<string, string>,
): Promise<string> {
  const resolved = resolve(input);
  const hit = cache?.get(resolved);
  if (hit) return hit;

  let current = resolved;
  const suffix: string[] = [];
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const real = await realpath(current);
      const out = suffix.length ? join(real, ...suffix.reverse()) : real;
      cache?.set(resolved, out);
      return out;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        cache?.set(resolved, resolved);
        return resolved;
      }
      const parent = dirname(current);
      if (parent === current) break;
      suffix.push(relative(parent, current));
      current = parent;
    }
  }

  cache?.set(resolved, resolved);
  return resolved;
}

function command(cwd: string) {
  if (!isAbsolute(cwd)) throw new Error('Missing session directory');
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'])
    delete (env as NodeJS.ProcessEnv)[key];
  return async function git(...args: string[]) {
    const { stdout } = await run('git', args, { cwd, env, timeout: 10000, maxBuffer: 4194304 });
    return stdout;
  };
}

function trimTrailingNewline(value: string): string {
  return value.replace(/\r?\n$/, '');
}

export async function inspectGit(
  cwd: string,
  pathCache?: Map<string, string>,
): Promise<GitCheckout> {
  if (!isAbsolute(cwd)) throw new Error('Missing session directory');
  const canonicalCwd = await canonicalizePath(cwd, pathCache);
  const git = command(canonicalCwd);
  let paths: string;
  try {
    paths = trimTrailingNewline(
      await git(
        'rev-parse',
        '--show-toplevel',
        '--absolute-git-dir',
        '--path-format=absolute',
        '--git-common-dir',
      ),
    );
  } catch (error) {
    if (/^fatal: not a git repository/.test((error as { stderr?: string }).stderr ?? ''))
      return { kind: 'directory', cwd: canonicalCwd };
    throw error;
  }
  const [rawRoot, rawDir, rawCommon, ...extra] = paths.split(/\r?\n/);
  if (extra.length || !rawRoot || !rawDir || !rawCommon) throw new Error('Unexpected Git paths');
  const [root, dir, commonDir] = await Promise.all([
    canonicalizePath(rawRoot, pathCache),
    canonicalizePath(rawDir, pathCache),
    canonicalizePath(rawCommon, pathCache),
  ]);
  const kind = isSamePath(dir, commonDir) ? ('main' as const) : ('linked' as const);
  let branch: string | null = null;
  let commit: string | null = null;
  try {
    branch = trimTrailingNewline(await git('symbolic-ref', '--quiet', 'HEAD')).replace(
      /^refs\/heads\//,
      '',
    );
  } catch (error) {
    if ((error as { code?: number }).code !== 1) throw error;
    commit = trimTrailingNewline(await git('rev-parse', '--short=10', 'HEAD'));
  }
  return { cwd: canonicalCwd, root, commonDir, kind, branch, commit };
}

interface RawWorktreeStanza {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  prunable: boolean;
  locked: boolean;
}

function parseWorktreePorcelainTokens(tokens: string[]): RawWorktreeStanza[] {
  const entries: RawWorktreeStanza[] = [];
  let current: RawWorktreeStanza | null = null;

  const flush = () => {
    if (current) {
      entries.push(current);
      current = null;
    }
  };

  for (const token of tokens) {
    if (token === '') {
      flush();
      continue;
    }
    if (token.startsWith('worktree ')) {
      flush();
      current = {
        path: token.slice('worktree '.length),
        head: null,
        branch: null,
        detached: false,
        bare: false,
        prunable: false,
        locked: false,
      };
      continue;
    }
    if (!current) continue;
    if (token.startsWith('HEAD ')) {
      current.head = token.slice('HEAD '.length) || null;
    } else if (token.startsWith('branch ')) {
      current.branch = token.slice('branch '.length).replace(/^refs\/heads\//, '') || null;
    } else if (token === 'detached') {
      current.detached = true;
    } else if (token === 'bare') {
      current.bare = true;
    } else if (token === 'prunable' || token.startsWith('prunable ')) {
      current.prunable = true;
    } else if (token === 'locked' || token.startsWith('locked ')) {
      current.locked = true;
    }
  }
  flush();
  return entries;
}

export async function listWorktrees(
  cwd: string,
  pathCache?: Map<string, string>,
): Promise<WorktreeEntry[]> {
  const git = command(cwd);
  let tokens: string[];
  try {
    const nulOutput = await git('worktree', 'list', '--porcelain', '-z');
    tokens = nulOutput.split('\0');
  } catch {
    const lineOutput = await git('worktree', 'list', '--porcelain');
    tokens = lineOutput.split(/\r?\n/);
  }

  const parsed = parseWorktreePorcelainTokens(tokens);
  const live: WorktreeEntry[] = [];
  const seen = new Set<string>();

  for (let idx = 0; idx < parsed.length; idx += 1) {
    const item = parsed[idx];
    if (item.bare || item.prunable || !item.path) continue;
    let real: string;
    try {
      real = await realpath(item.path);
    } catch {
      continue;
    }
    const key = normalizeComparePath(real);
    if (seen.has(key)) continue;
    seen.add(key);
    pathCache?.set(resolve(item.path), real);
    live.push({
      root: real,
      head: item.head,
      branch: item.branch,
      detached: item.detached,
      locked: item.locked,
      isMain: idx === 0,
    });
  }

  live.sort((a, b) => b.root.length - a.root.length);
  return live;
}

export function matchWorktree(
  canonicalPath: string,
  worktreesSortedLongestFirst: readonly WorktreeEntry[],
): WorktreeEntry | null {
  for (const entry of worktreesSortedLongestFirst) {
    if (isSameOrInside(canonicalPath, entry.root)) return entry;
  }
  return null;
}

export async function listBranches(cwd: string) {
  const output = trimTrailingNewline(
    await command(cwd)(
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:strip=2)%09%(if)%(worktreepath)%(then)1%(else)0%(end)',
      'refs/heads/',
    ),
  );
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((row) => {
      const [name, flag] = row.split('\t');
      return { name, occupied: flag === '1' };
    });
}

const switching = new Set<string>();

export async function changeBranch(
  input: { root: string; head: string; target: string; cwd: string },
  idle: () => Promise<boolean>,
): Promise<'ok' | 'busy' | 'changed' | 'dirty' | 'blocked'> {
  const pathCache = new Map<string, string>();
  const root = await canonicalizePath(input.root, pathCache);
  const cwd = await canonicalizePath(input.cwd, pathCache);
  const lockKey = normalizeComparePath(root);
  const { head, target } = input;
  if (switching.has(lockKey)) return 'busy';
  switching.add(lockKey);
  try {
    const current = await inspectGit(cwd, pathCache);
    if (
      current.kind === 'directory' ||
      !isSamePath(current.root, root) ||
      (current.branch ?? current.commit) !== head
    )
      return 'changed';
    if (
      target.startsWith('-') ||
      !(await listBranches(root)).some((b) => b.name === target && !b.occupied)
    )
      return 'blocked';
    const git = command(root);
    if (trimTrailingNewline(await git('status', '--porcelain', '--untracked-files=normal')))
      return 'dirty';
    if (!(await idle())) return 'busy';
    await git('switch', '--no-guess', '--no-overwrite-ignore', '--', target);
    const after = await inspectGit(cwd, pathCache);
    return after.kind !== 'directory' && after.branch === target ? 'ok' : 'changed';
  } catch {
    return 'blocked';
  } finally {
    switching.delete(lockKey);
  }
}
