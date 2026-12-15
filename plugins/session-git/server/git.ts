import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute, normalize } from 'node:path';

const run = promisify(execFile);
function command(cwd: string) {
  if (!isAbsolute(cwd)) throw new Error('Missing session directory');
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'])
    delete (env as NodeJS.ProcessEnv)[key];
  return async function git(...args: string[]) {
    const { stdout } = await run('git', args, { cwd, env, timeout: 10000, maxBuffer: 4194304 });
    return stdout.replace(/\r?\n$/, '');
  };
}
export async function inspectGit(cwd: string) {
  const git = command(cwd);
  let paths: string;
  try {
    paths = await git(
      'rev-parse',
      '--show-toplevel',
      '--absolute-git-dir',
      '--path-format=absolute',
      '--git-common-dir',
    );
  } catch (error) {
    if (/^fatal: not a git repository/.test((error as { stderr?: string }).stderr ?? ''))
      return { kind: 'directory' as const, cwd };
    throw error;
  }
  const [root, dir, common, ...extra] = paths.split(/\r?\n/);
  if (extra.length || !root || !dir || !common) throw new Error('Unexpected Git paths');
  const kind = normalize(dir) === normalize(common) ? ('main' as const) : ('linked' as const);
  let branch: string | null = null;
  let commit: string | null = null;
  try {
    branch = (await git('symbolic-ref', '--quiet', 'HEAD')).replace(/^refs\/heads\//, '');
  } catch (error) {
    if ((error as { code?: number }).code !== 1) throw error;
    commit = await git('rev-parse', '--short=10', 'HEAD');
  }
  return { cwd, root, kind, branch, commit };
}

export async function listBranches(cwd: string) {
  const output = await command(cwd)(
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname:strip=2)%09%(if)%(worktreepath)%(then)1%(else)0%(end)',
    'refs/heads/',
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
  const { root, head, target, cwd } = input;
  if (switching.has(root)) return 'busy';
  switching.add(root);
  try {
    const current = await inspectGit(cwd);
    if (
      current.kind === 'directory' ||
      current.root !== root ||
      (current.branch ?? current.commit) !== head
    )
      return 'changed';
    if (
      target.startsWith('-') ||
      !(await listBranches(root)).some((b) => b.name === target && !b.occupied)
    )
      return 'blocked';
    const git = command(root);
    if (await git('status', '--porcelain', '--untracked-files=normal')) return 'dirty';
    if (!(await idle())) return 'busy';
    await git('switch', '--no-guess', '--no-overwrite-ignore', '--', target);
    const after = await inspectGit(cwd);
    return after.branch === target ? 'ok' : 'changed';
  } catch {
    return 'blocked';
  } finally {
    switching.delete(root);
  }
}
