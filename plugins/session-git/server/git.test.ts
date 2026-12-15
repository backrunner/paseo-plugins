import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectGit, changeBranch, listBranches } from './git';

test('resolves the session directory even when the workspace has other checkouts', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'session-git-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'main repo');
  const linked = join(base, 'second checkout');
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
  assert.deepEqual(await inspectGit(root), {
    kind: 'main',
    cwd: root,
    root,
    branch: 'main',
    commit: null,
  });
  git('commit', '-qm', 'init', '--allow-empty');
  git('worktree', 'add', '-q', '-b', 'feature/test', linked);
  const cwd = join(linked, 'sub');
  mkdirSync(cwd);
  assert.deepEqual(await inspectGit(cwd), {
    kind: 'linked',
    cwd,
    root: linked,
    branch: 'feature/test',
    commit: null,
  });
  git('-C', linked, 'switch', '-qc', 'other');
  assert.equal((await inspectGit(cwd)).branch, 'other');
  assert.equal((await inspectGit(root)).branch, 'main');
  git('-C', linked, 'switch', '-q', '--detach');
  assert.deepEqual(await inspectGit(cwd), {
    kind: 'linked',
    cwd,
    root: linked,
    branch: null,
    commit: git('rev-parse', '--short=10', 'HEAD'),
  });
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
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(root, 'untracked'), 'keep');
  assert.equal(
    await changeBranch({ ...input, target: 'main', head: 'feature/new' }, idle),
    'dirty',
  );
  assert.equal(git('branch', '--show-current'), 'feature/new');
});
