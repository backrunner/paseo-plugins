import type { PluginServerContext } from '@getpaseo/plugin/server';
import { inspect, branches, switchBranch } from './shared/contract';
import { changeBranch, isSamePath, listBranches } from './server/git';
import {
  SessionGitResolver,
  isSwitchableStatus,
  isWorkingAgent,
  type SessionClient,
  type SessionTarget,
} from './server/session';

async function current(paseo: SessionClient, { agentId, workspaceId }: SessionTarget) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.workspaceId !== workspaceId || agent.archivedAt)
    throw new Error('Session unavailable');
  return agent;
}

export default function contribute(server: PluginServerContext) {
  const resolver = new SessionGitResolver();

  server.handle(inspect, async (input, { paseo }) => {
    const agent = await current(paseo, input);
    const resolved = await resolver.resolve(paseo, agent);
    if (resolved.kind === 'directory') {
      return {
        kind: 'directory' as const,
        cwd: resolved.cwd,
        registeredCwd: resolved.registeredCwd,
      };
    }
    return {
      kind: resolved.kind,
      cwd: resolved.cwd,
      registeredCwd: resolved.registeredCwd,
      root: resolved.root,
      branch: resolved.branch,
      commit: resolved.commit,
      source: resolved.source,
      recordedBranch: resolved.recordedBranch,
    };
  });

  server.handle(branches, async (input, { paseo }) => {
    const agent = await current(paseo, input);
    const state = await resolver.resolve(paseo, agent, { bypassCache: true });
    if (state.kind === 'directory') return { busy: true, items: [] };
    const [idle, items] = await Promise.all([
      isWorkingAgent(agent) || !isSwitchableStatus(agent.status)
        ? Promise.resolve(false)
        : resolver.isWorktreeIdle(paseo, input, state.root, state.commonDir),
      listBranches(state.root),
    ]);
    return { busy: !idle, items };
  });

  server.handle(switchBranch, async (input, { paseo }) => {
    const agent = await current(paseo, input);
    if (isWorkingAgent(agent) || !isSwitchableStatus(agent.status)) return 'busy' as const;
    const state = await resolver.resolve(paseo, agent, { bypassCache: true });
    if (state.kind === 'directory' || !isSamePath(state.root, input.root)) {
      return 'changed' as const;
    }
    const result = await changeBranch(
      {
        root: state.root,
        cwd: state.cwd,
        head: input.head,
        target: input.target,
      },
      () => resolver.isWorktreeIdle(paseo, input, state.root, state.commonDir),
    );
    if (result === 'ok') {
      resolver.recordManualSwitch(input.agentId, state.root, input.target);
    }
    return result;
  });

  const stopTurnAfter = server.addHook('agent.turn.after', async ({ agent }, { paseo }) => {
    await resolver.observeTurnFinished(paseo, agent.id);
  });
  const stopWorktreeCreate = server.addHook('worktree.create.after', async () => {
    resolver.invalidateAllWorktrees();
  });
  const stopCloseAfter = server.addHook('agent.close.after', async ({ agent }) => {
    resolver.invalidateAgent(agent.id);
  });
  const stopArchiveAfter = server.addHook('agent.archive.after', async ({ agent }) => {
    resolver.removeAgent(agent.id);
  });
  const stopWorkspaceArchive = server.addHook('workspace.archive.after', async () => {
    resolver.invalidateAllWorktrees();
  });

  return () => {
    stopTurnAfter();
    stopWorktreeCreate();
    stopCloseAfter();
    stopArchiveAfter();
    stopWorkspaceArchive();
  };
}
