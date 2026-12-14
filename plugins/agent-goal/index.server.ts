import type { PluginServerContext } from '@getpaseo/plugin/server';
import {
  DEFAULT_GOAL_PLUGIN_CONFIG,
  GOAL_TOOL_NAME,
  goalInspectRpc,
  goalMutateRpc,
  goalPluginSettings,
  workspaceGoalsInspectRpc,
  type GoalPluginConfig,
} from './shared/contracts';
import {
  GoalCoordinator,
  buildGoalManagerTool,
  buildProviderGoalPromptGuidance,
} from './server/goal-coordinator';

export default function contribute(server: PluginServerContext) {
  let currentConfig: GoalPluginConfig = DEFAULT_GOAL_PLUGIN_CONFIG;

  const settingsHandle = server.registerSettings(goalPluginSettings);
  const syncSettings = (state: { status: string; values?: GoalPluginConfig }) => {
    if (state.status === 'ready' && state.values) {
      currentConfig = state.values;
    }
  };
  void settingsHandle
    .read()
    .then(syncSettings)
    .catch(() => {});
  const removeSettingsSub = settingsHandle.subscribe(syncSettings);

  const coordinator = new GoalCoordinator({
    getConfig: () => currentConfig,
    notifications: server.notifications,
  });

  const goalTool = buildGoalManagerTool(coordinator);

  server.handle(goalInspectRpc, ({ agentId }, { paseo }) => coordinator.inspectRpc(paseo, agentId));

  server.handle(goalMutateRpc, (input, { paseo }) => coordinator.mutateRpc(paseo, input));

  server.handle(workspaceGoalsInspectRpc, async ({ workspaceId }, { paseo }) => ({
    rows: await coordinator.inspectWorkspaceRows(paseo, workspaceId),
  }));

  const removeOpenBefore = server.addHook('agent.open.before', async ({ request }) => {
    if (request.background || request.purpose === 'history') return;

    const canAttachTool =
      request.capabilities?.tools !== false &&
      !request.capabilities?.disabledTools?.includes(GOAL_TOOL_NAME);
    if (!canAttachTool) return;

    const canAppendPrompt = request.capabilities?.appendSystemPrompt !== false;
    const guidance = buildProviderGoalPromptGuidance(request.provider);
    const existingTools = request.tools.some((t) => t.name === GOAL_TOOL_NAME)
      ? request.tools
      : [...request.tools, goalTool];
    const existingPrompts = request.appendSystemPrompt ?? [];
    const nextPrompts = existingPrompts.includes(guidance)
      ? existingPrompts
      : [...existingPrompts, guidance];

    return {
      ...request,
      tools: existingTools,
      ...(canAppendPrompt ? { appendSystemPrompt: nextPrompts } : {}),
    };
  });

  const removeTurnBefore = server.addHook('agent.turn.before', async ({ agent }, { paseo }) => {
    if (agent.background) return;
    await coordinator.handleTurnStarted(paseo, agent.id, agent.metadata);
  });

  const removeTurnAfter = server.addHook('agent.turn.after', async ({ agent }, { paseo }) => {
    if (agent.background) return;
    await coordinator.handleTurnEnded(paseo, agent.id);
  });

  const removeCloseAfter = server.addHook('agent.close.after', async ({ agent }) => {
    coordinator.recordAgentClosed(agent.id);
  });

  return () => {
    removeCloseAfter();
    removeTurnAfter();
    removeTurnBefore();
    removeOpenBefore();
    removeSettingsSub();
    coordinator.dispose();
  };
}
