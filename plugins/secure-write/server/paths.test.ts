import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifySensitivePath, inspectTargetPath } from './paths';

test('inspectTargetPath resolves workspace-relative and outside paths accurately', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'secure-write-paths-'));
  try {
    const workspace = path.join(root, 'workspace');
    const outside = path.join(root, 'outside');
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });

    const inside = await inspectTargetPath('.env.local', workspace, {
      homedir: root,
      skipGitCheck: true,
    });
    assert.equal(inside.outsideWorkspace, false);
    assert.equal(inside.displayPath, '.env.local');
    assert.equal(inside.fileExists, false);
    assert.equal(inside.sensitivePathKind, null);

    const traversal = await inspectTargetPath('../outside/secrets.env', workspace, {
      homedir: root,
      skipGitCheck: true,
    });
    assert.equal(traversal.outsideWorkspace, true);
    assert.equal(traversal.displayPath, '~/outside/secrets.env');

    const tilde = await inspectTargetPath('~/outside/token.txt', workspace, {
      homedir: root,
      skipGitCheck: true,
    });
    assert.equal(tilde.outsideWorkspace, true);
    assert.equal(tilde.displayPath, '~/outside/token.txt');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('inspectTargetPath detects symlink escapes outside workspace (existing and dangling)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'secure-write-symlink-'));
  try {
    const workspace = path.join(root, 'workspace');
    const outside = path.join(root, 'outside');
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });

    const existingTarget = path.join(outside, 'target.env');
    await writeFile(existingTarget, 'A=1\n');
    await symlink(existingTarget, path.join(workspace, 'escape-existing.env'));

    const resExisting = await inspectTargetPath('escape-existing.env', workspace, {
      homedir: root,
      skipGitCheck: true,
    });
    assert.equal(resExisting.outsideWorkspace, true);
    assert.ok(resExisting.symlinkTarget?.endsWith('target.env'));

    const danglingTarget = path.join(outside, 'not-created-yet.env');
    await symlink(danglingTarget, path.join(workspace, 'escape-dangling.env'));

    const resDangling = await inspectTargetPath('escape-dangling.env', workspace, {
      homedir: root,
      skipGitCheck: true,
    });
    assert.equal(resDangling.outsideWorkspace, true);
    assert.ok(resDangling.symlinkTarget?.endsWith('not-created-yet.env'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('classifySensitivePath detects .git, .ssh, shell profiles, and system dirs', () => {
  assert.equal(classifySensitivePath('/repo/.git/hooks/pre-commit', '/Users/test'), 'git-internal');
  assert.equal(classifySensitivePath('/Users/test/.ssh/authorized_keys', '/Users/test'), 'ssh');
  assert.equal(classifySensitivePath('/Users/test/.zshrc', '/Users/test'), 'shell-profile');
  assert.equal(
    classifySensitivePath('/Users/test/.config/fish/config.fish', '/Users/test'),
    'shell-profile',
  );
  assert.equal(classifySensitivePath('/etc/hosts', '/Users/test'), 'system-dir');
  assert.equal(classifySensitivePath('/Users/test/project/.env.local', '/Users/test'), null);
});

test('inspectTargetPath detects git tracked vs not-ignored vs ignored files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'secure-write-git-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await writeFile(path.join(root, '.gitignore'), '.env.local\n');
    await writeFile(path.join(root, 'tracked.env'), 'FOO=bar\n');
    execFileSync('git', ['add', 'tracked.env'], { cwd: root });

    const tracked = await inspectTargetPath('tracked.env', root, { homedir: os.homedir() });
    assert.equal(tracked.gitWarning, 'tracked');

    const ignored = await inspectTargetPath('.env.local', root, { homedir: os.homedir() });
    assert.equal(ignored.gitWarning, null);

    const notIgnored = await inspectTargetPath('secrets.json', root, { homedir: os.homedir() });
    assert.equal(notIgnored.gitWarning, 'not-ignored');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dangling parent links resolve outside the workspace before directories are created', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'secure-write-parent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  await symlink('../outside', path.join(workspace, 'configs'), 'dir');
  const target = await inspectTargetPath('configs/missing/.env', workspace, {
    homedir: root,
    skipGitCheck: true,
  });
  assert.equal(target.outsideWorkspace, true);
  assert.equal(target.displayPath, '~/outside/missing/.env');
  assert.equal(target.symlinkTarget, target.resolvedPath);
  assert.equal(
    (await inspectTargetPath('..config', workspace, { skipGitCheck: true })).outsideWorkspace,
    false,
  );
});
