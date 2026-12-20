import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeShellCommand } from './shell';
import { ClaudeTranscriptReader } from './claude';
import { SessionGitResolver, type SessionClient, type TimelineEntry } from './session';
import contribute from '../index.server';
import { inspect, branches, switchBranch } from '../shared/contract';

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-C',
      cwd,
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
}

interface FakeAgent {
  id: string;
  workspaceId: string;
  provider: string;
  cwd: string;
  status: 'initializing' | 'idle' | 'running' | 'error' | 'closed';
  updatedAt: string;
  archivedAt?: string | null;
  activeTurn?: { turnId: string; startedAt: string | null } | null;
  backgroundWork?: { count: number };
  attentionReason?: 'finished' | 'error' | 'permission' | null;
  persistence?: { provider: string; sessionId: string } | null;
  runtimeInfo?: { provider: string; sessionId: string | null };
  timeline: TimelineEntry[];
}

function makeToolEntry(
  seq: number,
  item: Record<string, unknown>,
  options?: { turnId?: string; timestamp?: string },
): TimelineEntry {
  return {
    seqStart: seq,
    seqEnd: seq,
    provider: 'codex',
    turnId: options?.turnId ?? 'turn-1',
    timestamp: options?.timestamp ?? new Date(1700000000000 + seq * 1000).toISOString(),
    item: {
      type: 'tool_call',
      callId: `call-${seq}`,
      status: 'completed',
      error: null,
      ...item,
    },
  } as unknown as TimelineEntry;
}

function createFakePaseo(agents: FakeAgent[], claudeConfigDir?: string): SessionClient {
  const byId = new Map(agents.map((a) => [a.id, a]));
  return {
    config: {
      async get() {
        return {
          requestId: 'req-1',
          config: {
            providers: {
              claude: { env: claudeConfigDir ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {} },
            },
          },
        };
      },
    },
    agents: {
      async list() {
        return {
          entries: agents.filter((a) => !a.archivedAt).map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: undefined },
        };
      },
      ref(id: string) {
        return {
          async refresh() {
            const agent = byId.get(id);
            return agent ? { agent, project: null } : null;
          },
          timeline: {
            async refetch(opts?: { direction?: string; cursor?: { seq: number }; limit?: number }) {
              const agent = byId.get(id);
              const all = agent?.timeline ?? [];
              const limit = opts?.limit ?? 60;
              let slice: TimelineEntry[];
              if (opts?.direction === 'before' && opts.cursor) {
                const older = all.filter((e) => e.seqEnd < opts.cursor!.seq);
                slice = older.slice(-limit);
                return {
                  agentId: id,
                  epoch: 'ep-1',
                  entries: slice,
                  hasOlder: older.length > slice.length,
                  startCursor: slice[0] ? { seq: slice[0].seqStart } : undefined,
                };
              }
              slice = all.slice(-limit);
              return {
                agentId: id,
                epoch: 'ep-1',
                entries: slice,
                hasOlder: all.length > slice.length,
                startCursor: slice[0] ? { seq: slice[0].seqStart } : undefined,
              };
            },
          },
        };
      },
    },
  } as unknown as SessionClient;
}

test('analyzeShellCommand handles wrappers, variables, heredocs, cd, git -C, and read-only detection', () => {
  const base = '/projects/mixless';

  const simple = analyzeShellCommand(
    'pwd; ls -la /projects | head; git status --short --branch 2>/dev/null',
    base,
  );
  assert.equal(simple.readOnly, true);
  assert.deepEqual(simple.cdTargets, []);
  assert.deepEqual(simple.gitTargets, []);

  const cdAndBuild = analyzeShellCommand(
    'set -eu\ncd "../mixless-deformer" && rtk proxy cargo test',
    base,
  );
  assert.equal(cdAndBuild.readOnly, false);
  assert.deepEqual(cdAndBuild.cdTargets, ['/projects/mixless-deformer']);

  const wtCreate = analyzeShellCommand(
    `set -eu
dst=/projects/mixless-deformer
rtk proxy env GIT_TERMINAL_PROMPT=0 git worktree add -b feat/deformer "$dst" main`,
    base,
  );
  assert.deepEqual(wtCreate.worktreeAdds, [
    { path: '/projects/mixless-deformer', branch: 'feat/deformer' },
  ]);

  const heredoc = analyzeShellCommand(
    `cat <<'EOF'
cd /projects/fake-worktree
git switch fake-branch
EOF
node -e "git switch not-a-command"`,
    base,
  );
  assert.deepEqual(heredoc.cdTargets, []);
  assert.deepEqual(heredoc.localBranchSwitches, []);
  assert.deepEqual(heredoc.gitTargets, []);

  const fileCheckout = analyzeShellCommand('git checkout -- website/pnpm-lock.yaml', base);
  assert.deepEqual(fileCheckout.localBranchSwitches, []);
  assert.equal(fileCheckout.readOnly, false);

  const realSwitch = analyzeShellCommand(
    'rtk proxy git -C /projects/wt-a switch -c feat/alpha',
    base,
  );
  assert.deepEqual(realSwitch.gitTargets, [
    { path: '/projects/wt-a', mutating: true, switchedBranch: 'feat/alpha' },
  ]);

  const readOnlyGitC = analyzeShellCommand(
    'git -C /projects/wt-a log -1 && git -C /projects/wt-a status',
    base,
  );
  assert.equal(readOnlyGitC.readOnly, true);
  assert.deepEqual(readOnlyGitC.gitTargets, [
    { path: '/projects/wt-a', mutating: false, switchedBranch: null },
    { path: '/projects/wt-a', mutating: false, switchedBranch: null },
  ]);

  const subshell = analyzeShellCommand('(cd /projects/wt-a && git status) && pwd', base);
  assert.equal(subshell.readOnly, true);
  assert.deepEqual(subshell.cdTargets, ['/projects/wt-a']);
});

test('ClaudeTranscriptReader reads latest non-sidechain cwd and gitBranch from tail', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'session-git-claude-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = join(base, '.claude');
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const projectDir = join(configDir, 'projects', 'custom-slug');
  mkdirSync(projectDir, { recursive: true });
  const file = join(projectDir, `${sessionId}.jsonl`);

  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'user',
        sessionId,
        isSidechain: false,
        cwd: '/repo',
        gitBranch: 'main',
        timestamp: '2026-12-18T01:00:00.000Z',
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId,
        isSidechain: false,
        cwd: '/repo-wt',
        gitBranch: 'feat/worktree',
        timestamp: '2026-12-18T02:00:00.000Z',
      }),
      // Sidechain subagent record must be ignored.
      JSON.stringify({
        type: 'assistant',
        sessionId,
        isSidechain: true,
        cwd: '/repo',
        gitBranch: 'main',
        timestamp: '2026-12-18T02:05:00.000Z',
      }),
      // Non-cwd record at tail must be skipped.
      JSON.stringify({ type: 'api-request', sessionId }),
    ].join('\n') + '\n',
  );

  const reader = new ClaudeTranscriptReader();
  const state = await reader.read({ cwd: '/repo', claudeConfigDir: configDir, sessionId });
  assert.equal(state?.cwd, '/repo-wt');
  assert.equal(state?.gitBranch, 'feat/worktree');
  assert.equal(state?.timestamp, '2026-12-18T02:00:00.000Z');
});

test('resolves different worktrees and branches per session across Codex, Claude, and Antigravity', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'session-git-multi-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mainRepo = join(base, 'mixless');
  const wtDeformer = join(base, 'mixless-deformer');
  const wtClaude = join(mainRepo, '.claude', 'worktrees', 'fix-ui');
  const foreignRepo = join(base, 'foreign-ref');
  mkdirSync(mainRepo);
  mkdirSync(foreignRepo);

  runGit(mainRepo, 'init', '-q', '-b', 'main');
  runGit(mainRepo, 'commit', '-qm', 'init', '--allow-empty');
  runGit(mainRepo, 'branch', 'feat/idle-branch');
  runGit(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/deformer', wtDeformer);
  runGit(mainRepo, 'worktree', 'add', '-q', '-b', 'worktree-fix-ui', wtClaude);

  runGit(foreignRepo, 'init', '-q', '-b', 'foreign-branch');
  runGit(foreignRepo, 'commit', '-qm', 'init', '--allow-empty');

  const claudeConfigDir = join(base, 'claude-home');
  const claudeSessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const slugDir = join(claudeConfigDir, 'projects', 'mixless-slug');
  mkdirSync(slugDir, { recursive: true });
  writeFileSync(
    join(slugDir, `${claudeSessionId}.jsonl`),
    JSON.stringify({
      type: 'assistant',
      sessionId: claudeSessionId,
      isSidechain: false,
      cwd: wtClaude,
      gitBranch: 'worktree-fix-ui',
      timestamp: '2026-12-18T10:00:00.000Z',
    }) + '\n',
  );

  // 1) Codex agent working in wtDeformer even though agent.cwd is mainRepo,
  //    with a stray read-only inspection in mainRepo and a relative edit path.
  const codexInWt: FakeAgent = {
    id: 'agent-codex-wt',
    workspaceId: 'wks-1',
    provider: 'codex',
    cwd: mainRepo,
    status: 'running',
    updatedAt: '2026-12-18T10:01:00.000Z',
    activeTurn: { turnId: 'turn-2', startedAt: '2026-12-18T10:00:00.000Z' },
    timeline: [
      makeToolEntry(1, {
        name: 'shell',
        detail: { type: 'shell', cwd: wtDeformer, command: 'cargo check' },
      }),
      makeToolEntry(2, {
        name: 'shell',
        detail: { type: 'shell', cwd: wtDeformer, command: 'cargo test' },
      }),
      // Codex relative edit path must NOT falsely resolve to mainRepo.
      makeToolEntry(3, { name: 'edit', detail: { type: 'edit', filePath: 'src/lib.rs' } }),
      // Single read-only command in mainRepo must NOT cause flicker away from wtDeformer.
      makeToolEntry(4, {
        name: 'shell',
        detail: { type: 'shell', cwd: mainRepo, command: 'pwd; git status --short' },
      }),
      // Inspecting a foreign repo must NOT hijack the session repo.
      makeToolEntry(5, {
        name: 'shell',
        detail: { type: 'shell', cwd: foreignRepo, command: 'git log -1' },
      }),
    ],
  };

  // 2) Claude agent using EnterWorktree / persistent cd (timeline Bash lacks detail.cwd,
  //    but Claude JSONL records cwd = wtClaude).
  const claudeInWt: FakeAgent = {
    id: 'agent-claude-wt',
    workspaceId: 'wks-2',
    provider: 'claude',
    cwd: mainRepo,
    status: 'idle',
    updatedAt: '2026-12-18T10:02:00.000Z',
    persistence: { provider: 'claude', sessionId: claudeSessionId },
    timeline: [makeToolEntry(1, { name: 'Bash', detail: { type: 'shell', command: 'npm test' } })],
  };

  // 3) Antigravity agent editing files in wtDeformer and running `cd` commands (no detail.cwd).
  const antigravityInWt: FakeAgent = {
    id: 'agent-ag-wt',
    workspaceId: 'wks-3',
    provider: 'antigravity',
    cwd: mainRepo,
    status: 'idle',
    updatedAt: '2026-12-18T10:03:00.000Z',
    timeline: [
      makeToolEntry(1, {
        name: 'edit_file',
        detail: { type: 'edit', filePath: join(wtDeformer, 'crates', 'a.rs') },
      }),
      makeToolEntry(2, {
        name: 'run_command',
        detail: { type: 'shell', command: `cd "${wtDeformer}" && cargo test` },
      }),
    ],
  };

  // 4) Idle agent working in mainRepo (should stay on main and NOT be blocked by codexInWt in wtDeformer!).
  const idleMain: FakeAgent = {
    id: 'agent-main',
    workspaceId: 'wks-4',
    provider: 'codex',
    cwd: mainRepo,
    status: 'idle',
    updatedAt: '2026-12-18T10:04:00.000Z',
    timeline: [
      makeToolEntry(1, {
        name: 'shell',
        detail: { type: 'shell', cwd: mainRepo, command: 'cargo build' },
      }),
    ],
  };

  // 5) Closed agent in mainRepo (should be switchable when idle!).
  const closedMain: FakeAgent = {
    id: 'agent-closed',
    workspaceId: 'wks-5',
    provider: 'antigravity',
    cwd: mainRepo,
    status: 'closed',
    updatedAt: '2026-12-18T10:05:00.000Z',
    timeline: [],
  };

  const paseo = createFakePaseo(
    [codexInWt, claudeInWt, antigravityInWt, idleMain, closedMain],
    claudeConfigDir,
  );
  const resolver = new SessionGitResolver();

  const resCodex = await resolver.resolve(paseo, codexInWt as never);
  assert.equal(resCodex.kind, 'linked');
  assert.equal(resCodex.root, wtDeformer);
  assert.equal(resCodex.branch, 'feat/deformer');
  assert.equal(resCodex.source, 'timeline');

  const resClaude = await resolver.resolve(paseo, claudeInWt as never);
  assert.equal(resClaude.kind, 'linked');
  assert.equal(resClaude.root, wtClaude);
  assert.equal(resClaude.branch, 'worktree-fix-ui');
  assert.equal(resClaude.source, 'claude');

  const resAg = await resolver.resolve(paseo, antigravityInWt as never);
  assert.equal(resAg.kind, 'linked');
  assert.equal(resAg.root, wtDeformer);
  assert.equal(resAg.branch, 'feat/deformer');
  assert.equal(resAg.source, 'timeline');

  const resMain = await resolver.resolve(paseo, idleMain as never);
  assert.equal(resMain.kind, 'main');
  assert.equal(resMain.root, mainRepo);
  assert.equal(resMain.branch, 'main');
  assert.equal(resMain.source, 'session');

  // Cross-worktree idle check:
  // - antigravityInWt IS blocked because codexInWt is running in wtDeformer!
  assert.equal(
    await resolver.isWorktreeIdle(
      paseo,
      { agentId: antigravityInWt.id, workspaceId: antigravityInWt.workspaceId },
      wtDeformer,
      resAg.commonDir,
    ),
    false,
  );
  // - idleMain in mainRepo is NOT blocked because codexInWt is isolated in wtDeformer!
  assert.equal(
    await resolver.isWorktreeIdle(
      paseo,
      { agentId: idleMain.id, workspaceId: idleMain.workspaceId },
      mainRepo,
      resMain.commonDir,
    ),
    true,
  );
  // - closedMain in mainRepo is also switchable!
  assert.equal(
    await resolver.isWorktreeIdle(
      paseo,
      { agentId: closedMain.id, workspaceId: closedMain.workspaceId },
      mainRepo,
      resMain.commonDir,
    ),
    true,
  );

  // Full server RPC check: switch branch on claudeInWt switches wtClaude, leaving mainRepo untouched!
  const handlers = new Map<
    string,
    (input: unknown, ctx: { paseo: SessionClient }) => Promise<unknown>
  >();
  const cleanup = contribute({
    handle(
      contract: { name: string },
      handler: (input: unknown, ctx: { paseo: SessionClient }) => Promise<unknown>,
    ) {
      handlers.set(contract.name, handler);
    },
    addHook() {
      return () => {};
    },
  } as never);
  t.after(() => cleanup());

  const inspectHandler = handlers.get(inspect.name)!;
  const branchesHandler = handlers.get(branches.name)!;
  const switchHandler = handlers.get(switchBranch.name)!;

  const claudeInspect = (await inspectHandler(
    { agentId: claudeInWt.id, workspaceId: claudeInWt.workspaceId },
    { paseo },
  )) as { kind: string; root: string; cwd: string; branch: string; recordedBranch: string | null };
  assert.equal(claudeInspect.branch, 'worktree-fix-ui');
  assert.equal(claudeInspect.root, wtClaude);
  assert.equal(claudeInspect.recordedBranch, null);

  const claudeBranches = (await branchesHandler(
    { agentId: claudeInWt.id, workspaceId: claudeInWt.workspaceId },
    { paseo },
  )) as { busy: boolean; items: Array<{ name: string; occupied: boolean }> };
  assert.equal(claudeBranches.busy, false);
  assert.equal(claudeBranches.items.find((b) => b.name === 'feat/deformer')?.occupied, true);
  assert.equal(claudeBranches.items.find((b) => b.name === 'feat/idle-branch')?.occupied, false);

  const switched = await switchHandler(
    {
      agentId: claudeInWt.id,
      workspaceId: claudeInWt.workspaceId,
      target: 'feat/idle-branch',
      head: 'worktree-fix-ui',
      root: claudeInspect.root,
      cwd: claudeInspect.cwd,
    },
    { paseo },
  );
  assert.equal(switched, 'ok');
  assert.equal(runGit(wtClaude, 'branch', '--show-current'), 'feat/idle-branch');
  assert.equal(runGit(mainRepo, 'branch', '--show-current'), 'main');

  // Manual switch through session-git does not trigger a stale recordedBranch warning.
  const afterManualSwitch = (await inspectHandler(
    { agentId: claudeInWt.id, workspaceId: claudeInWt.workspaceId },
    { paseo },
  )) as { branch: string; recordedBranch: string | null };
  assert.equal(afterManualSwitch.branch, 'feat/idle-branch');
  assert.equal(afterManualSwitch.recordedBranch, null);

  // When an external process switches the shared worktree back, Claude session detects drift!
  // Write a newer transcript line for worktree-fix-ui then externally switch wtClaude to another branch.
  runGit(wtClaude, 'switch', '-q', 'worktree-fix-ui');
  writeFileSync(
    join(slugDir, `${claudeSessionId}.jsonl`),
    JSON.stringify({
      type: 'assistant',
      sessionId: claudeSessionId,
      isSidechain: false,
      cwd: wtClaude,
      gitBranch: 'worktree-fix-ui',
      timestamp: new Date(Date.now() + 5000).toISOString(),
    }) + '\n',
  );
  runGit(wtClaude, 'switch', '-q', 'feat/idle-branch');

  const drifted = (await inspectHandler(
    { agentId: claudeInWt.id, workspaceId: claudeInWt.workspaceId },
    { paseo },
  )) as { branch: string; recordedBranch: string | null };
  assert.equal(drifted.branch, 'feat/idle-branch');
  assert.equal(drifted.recordedBranch, 'worktree-fix-ui');
});

test('handles ExitWorktree, removed worktrees, and non-git parent workspaces cleanly', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'session-git-edge-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const repo = join(base, 'app');
  const wt = join(base, 'app-wt');
  mkdirSync(repo);
  runGit(repo, 'init', '-q', '-b', 'main');
  runGit(repo, 'commit', '-qm', 'init', '--allow-empty');
  runGit(repo, 'worktree', 'add', '-q', '-b', 'feat/temp', wt);

  // Agent entered worktree then called ExitWorktree -> returns to main.
  const exitedAgent: FakeAgent = {
    id: 'agent-exited',
    workspaceId: 'wks-1',
    provider: 'claude',
    cwd: repo,
    status: 'idle',
    updatedAt: '2026-12-18T11:00:00.000Z',
    timeline: [
      makeToolEntry(1, {
        name: 'EnterWorktree',
        detail: { type: 'unknown', input: {}, output: { worktreePath: wt } },
      }),
      makeToolEntry(2, {
        name: 'Edit',
        detail: { type: 'edit', filePath: join(wt, 'a.ts') },
      }),
      makeToolEntry(3, {
        name: 'ExitWorktree',
        detail: { type: 'unknown', input: { action: 'keep' }, output: 'Exited' },
      }),
    ],
  };

  // Agent whose workspace is the non-git parent directory `base`, working inside `wt`.
  const parentDirAgent: FakeAgent = {
    id: 'agent-parent',
    workspaceId: 'wks-2',
    provider: 'antigravity',
    cwd: base,
    status: 'idle',
    updatedAt: '2026-12-18T11:01:00.000Z',
    timeline: [
      makeToolEntry(1, {
        name: 'edit_file',
        detail: { type: 'edit', filePath: join(wt, 'src', 'index.ts') },
      }),
    ],
  };

  const paseo = createFakePaseo([exitedAgent, parentDirAgent]);
  const resolver = new SessionGitResolver();

  const resExited = await resolver.resolve(paseo, exitedAgent as never);
  assert.equal(resExited.kind, 'main');
  assert.equal(resExited.root, repo);
  assert.equal(resExited.branch, 'main');

  const resParent = await resolver.resolve(paseo, parentDirAgent as never);
  assert.equal(resParent.kind, 'linked');
  assert.equal(resParent.root, wt);
  assert.equal(resParent.branch, 'feat/temp');
  assert.equal(resParent.registeredCwd, base);

  // If the linked worktree is removed on disk, an agent whose timeline pointed there falls back cleanly.
  const removedWtAgent: FakeAgent = {
    id: 'agent-removed-wt',
    workspaceId: 'wks-3',
    provider: 'codex',
    cwd: repo,
    status: 'idle',
    updatedAt: '2026-12-18T11:02:00.000Z',
    timeline: [
      makeToolEntry(1, {
        name: 'shell',
        detail: { type: 'shell', cwd: wt, command: 'cargo test' },
      }),
    ],
  };
  const paseo2 = createFakePaseo([removedWtAgent]);
  const beforeRemove = await resolver.resolve(paseo2, removedWtAgent as never);
  assert.equal(beforeRemove.kind, 'linked');
  assert.equal(beforeRemove.branch, 'feat/temp');

  rmSync(wt, { recursive: true, force: true });
  const afterRemove = await resolver.resolve(paseo2, removedWtAgent as never);
  assert.equal(afterRemove.kind, 'main');
  assert.equal(afterRemove.root, repo);
  assert.equal(afterRemove.branch, 'main');

  // Shared-checkout drift via observeTurnFinished (works for non-Claude providers too).
  runGit(repo, 'branch', 'feat/other');
  await resolver.observeTurnFinished(paseo2, removedWtAgent.id);
  runGit(repo, 'switch', '-q', 'feat/other');
  const afterExternalSwitch = await resolver.resolve(paseo2, removedWtAgent as never);
  assert.equal(afterExternalSwitch.kind, 'main');
  assert.equal(afterExternalSwitch.branch, 'feat/other');
  assert.equal(afterExternalSwitch.recordedBranch, 'main');
});
