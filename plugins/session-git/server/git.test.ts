import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  inspectGit,
  changeBranch,
  listBranches,
  listWorktrees,
  matchWorktree,
  canonicalizePath,
} from './git';

test('resolves the session directory even when the workspace has other checkouts', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'session-git-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'main repo');
  const linked = join(base, 'second checkout');
  const nested = join(root, '.claude', 'worktrees', 'nested-wt');
  mkdirSync(root);
  assert.deepEqual(await inspectGit(root), { kind: 'directory', cwd: root });
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  const commonDir = join(root, '.git');
  assert.deepEqual(await inspectGit(root), {
    kind: 'main',
    cwd: root,
    root,
    commonDir,
    branch: 'main',
    commit: null,
  });
  git('commit', '-qm', 'init', '--allow-empty');
  git('worktree', 'add', '-q', '-b', 'feature/test', linked);
  git('worktree', 'add', '-q', '-b', 'feature/nested', nested);

  const worktrees = await listWorktrees(root);
  assert.equal(worktrees.length, 3);
  assert.equal(matchWorktree(join(nested, 'src', 'index.ts'), worktrees)?.root, nested);
  assert.equal(matchWorktree(join(linked, 'sub'), worktrees)?.root, linked);
  assert.equal(matchWorktree(join(root, 'src'), worktrees)?.root, root);
  assert.equal(matchWorktree(join(base, 'unrelated'), worktrees), null);

  const cwd = join(linked, 'sub');
  mkdirSync(cwd);
  assert.deepEqual(await inspectGit(cwd), {
    kind: 'linked',
    cwd,
    root: linked,
    commonDir,
    branch: 'feature/test',
    commit: null,
  });
  git('-C', linked, 'switch', '-qc', 'other');
  const linkedOther = await inspectGit(cwd);
  assert.equal(linkedOther.kind, 'linked');
  assert.equal(linkedOther.branch, 'other');
  const rootMain = await inspectGit(root);
  assert.equal(rootMain.kind, 'main');
  assert.equal(rootMain.branch, 'main');
  git('-C', linked, 'switch', '-q', '--detach');
  assert.deepEqual(await inspectGit(cwd), {
    kind: 'linked',
    cwd,
    root: linked,
    commonDir,
    branch: null,
    commit: git('rev-parse', '--short=10', 'HEAD'),
  });

  // Canonicalizes symlinks even when a nested path inside them does not yet exist.
  const link = join(base, 'linked-symlink');
  symlinkSync(linked, link, 'dir');
  assert.equal(
    await canonicalizePath(join(link, 'sub', 'future-file.ts')),
    join(linked, 'sub', 'future-file.ts'),
  );
  const linkInfo = await inspectGit(link);
  assert.equal(linkInfo.kind, 'linked');
  assert.equal(linkInfo.root, linked);

  // Prunable/removed worktrees are skipped cleanly by listWorktrees.
  rmSync(nested, { recursive: true, force: true });
  const afterRemove = await listWorktrees(root);
  assert.equal(afterRemove.length, 2);
  assert.equal(matchWorktree(join(nested, 'src'), afterRemove)?.root, root);

  await assert.rejects(inspectGit(join(base, 'missing')));
});

test('manual switching respects busy, stale, dirty and occupied branches', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-switch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-qm', 'init', '--allow-empty');
  git('branch', 'feature/new');
  const input = { cwd: root, root, head: 'main', target: 'feature/new' };
  const idle = async () => true;
  assert.equal((await listBranches(root)).find((b) => b.name === 'main')?.occupied, true);
  assert.equal(await changeBranch(input, async () => false), 'busy');
  assert.equal(await changeBranch({ ...input, head: 'old' }, idle), 'changed');
  assert.equal(await changeBranch({ ...input, target: '--force' }, idle), 'blocked');
  assert.equal(await changeBranch({ ...input, target: 'main' }, idle), 'blocked');
  assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(await changeBranch(input, idle), 'ok');
  assert.equal(git('branch', '--show-current'), 'feature/new');
  writeFileSync(join(root, 'untracked'), 'keep');
  assert.equal(
    await changeBranch({ ...input, target: 'main', head: 'feature/new' }, idle),
    'dirty',
  );
  assert.equal(git('branch', '--show-current'), 'feature/new');
});
