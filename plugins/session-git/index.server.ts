import type { PluginServerContext, PluginHandlerContext } from '@getpaseo/plugin/server';
import { isAbsolute, relative, sep } from 'node:path';
import { inspect, branches, switchBranch } from './shared/contract';
import { inspectGit, listBranches, changeBranch } from './server/git';

type Client = PluginHandlerContext['paseo'];
type Session = { agentId: string; workspaceId: string };

async function current(paseo: Client, { agentId, workspaceId }: Session) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.workspaceId !== workspaceId || agent.archivedAt)
    throw new Error('Session unavailable');
  return agent;
}
function working(agent: Awaited<ReturnType<typeof current>>) {
  return (
    agent.status === 'running' ||
    agent.status === 'initializing' ||
    !!agent.activeTurn ||
    !!agent.backgroundWork?.count ||
    agent.attentionReason === 'permission'
  );
}
async function idle(paseo: Client, input: Session, root: string, cwd: string) {
  let cursor: string | undefined;
  do {
    const result = await paseo.agents.list({
      scope: 'active',
      includeBackground: true,
      page: { limit: 200, cursor },
    });
    for (const { agent } of result.entries) {
      if (!working(agent)) continue;
      const path = relative(root, agent.cwd);
      if (
        agent.workspaceId === input.workspaceId ||
        (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
      )
        return false;
    }
    if (!result.pageInfo.hasMore) break;
    if (!result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) return false;
    cursor = result.pageInfo.nextCursor;
  } while (cursor);
  const agent = await current(paseo, input);
  return agent.cwd === cwd && agent.status === 'idle' && !working(agent);
}
export default function contribute(server: PluginServerContext) {
  server.handle(inspect, async (input, { paseo }) => inspectGit((await current(paseo, input)).cwd));
  server.handle(branches, async (input, { paseo }) => {
    const agent = await current(paseo, input);
    const state = await inspectGit(agent.cwd);
    if (state.kind === 'directory') return { busy: true, items: [] };
    return {
      busy: working(agent) || !(await idle(paseo, input, state.root, agent.cwd)),
      items: await listBranches(agent.cwd),
    };
  });
  server.handle(switchBranch, async (input, { paseo }) => {
    const agent = await current(paseo, input);
    if (working(agent) || agent.status !== 'idle') return 'busy' as const;
    if (agent.cwd !== input.cwd) return 'changed' as const;
    return changeBranch(input, () => idle(paseo, input, input.root, input.cwd));
  });
  return () => {};
}
