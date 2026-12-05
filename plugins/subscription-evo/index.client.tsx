import { useQuery } from '@tanstack/react-query';
import {
  useAgents,
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginWorkspaceRowBadgeItemProps,
} from '@getpaseo/plugin/client';
import { WorkspaceRowBadge } from '@getpaseo/plugin/client/ui';
import { QueuePanel, GoalPanel } from './client/panel';
import { AutomationSettings } from './client/settings';
import { useOnHostOnline } from './client/connection';
import { registerEntries } from './client/entries';
import { registerLaunches, useLaunchCounts } from './client/launches';
import { messages } from './client/messages';
import {
  clearClientState,
  drafts,
  commandRequests,
  retain,
  focus,
  requestId,
  queueChanged,
  settingsTargets,
} from './client/drafts';
import { parseSend } from './shared/commands';
import * as api from './shared/contracts';

function EvoWorkspaceBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const { t } = useTranslation(messages);
  const readCounts = useRpc(api.counts);
  const agents = useAgents({
    hosts: [host.id],
    where: (a) => a.workspaceId === workspaceId && !a.background,
  });
  const countsQuery = useQuery({
    queryKey: ['evo-queue-counts', host.id],
    queryFn: () => readCounts({}),
    refetchInterval: 5000,
    retry: false,
  });
  const launchesQuery = useLaunchCounts(host.id);
  useOnHostOnline(host.id, () => {
    void countsQuery.refetch();
    void launchesQuery.refetch();
  });
  const countsMap = countsQuery.data ?? {};
  let queuedMessages = 0;
  for (const ref of agents) queuedMessages += countsMap[ref.id] ?? 0;
  const launches = launchesQuery.data?.[workspaceId];
  const total = queuedMessages + (launches?.count ?? 0);
  if (!total) return null;
  return (
    <WorkspaceRowBadge
      icon="Clock"
      label={String(total)}
      tone={launches?.needsReview ? 'warning' : 'muted'}
      accessibilityLabel={t('pending', { count: total })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: 'automation',
    title: messages.message('automation'),
    icon: 'SlidersHorizontal',
    Component: AutomationSettings,
  });
  client.addAgentPanel({
    id: 'goal',
    title: messages.message('goal'),
    icon: 'Flag',
    Component: GoalPanel,
  });
  client.addAgentPanel({
    id: 'queue',
    title: messages.message('queue'),
    icon: 'ListOrdered',
    Component: QueuePanel,
  });
  client.addCommandCenterItem({
    id: 'queue',
    title: messages.message('queue'),
    icon: 'ListOrdered',
    context: 'agent',
    onSelect: ({ openPanel }) => openPanel('queue'),
  });
  client.addSlashCommand({
    name: 'evo-queue',
    description: messages.message('queue'),
    argumentHint: '',
    context: 'agent',
    onSubmit({ agent, paseo, openPanel }) {
      focus(`${paseo.agents.ref(agent.id).address.serverId}:${agent.id}`, { section: 'queue' });
      openPanel('queue');
    },
  });
  client.addSlashCommand({
    name: 'evo-send',
    description: messages.message('send'),
    argumentHint: 'idle|at <ISO>|after-quota <2-5m> -- message',
    context: 'agent',
    async onSubmit({ args, agent, paseo, rpc, openPanel }) {
      const key = `${paseo.agents.ref(agent.id).address.serverId}:${agent.id}`;
      retain(key, `/evo-send ${args}`);
      focus(key, { section: 'queue' });
      openPanel('queue');
      const input = parseSend(args);
      if (commandRequests.get(key)?.payload !== args)
        commandRequests.set(key, { payload: args, id: requestId() });
      await rpc(api.add, {
        agentId: agent.id,
        requestId: commandRequests.get(key)!.id,
        allowDelivery: true,
        ...input,
      });
      drafts.delete(key);
      commandRequests.delete(key);
      queueChanged();
    },
  });
  client.addSlashCommand({
    name: 'evo-retry',
    description: messages.message('retry'),
    argumentHint: '',
    context: 'agent',
    onSubmit({ agent, paseo, openSettings }) {
      settingsTargets.set(paseo.agents.ref(agent.id).address.serverId, agent.id);
      openSettings('automation');
    },
  });
  client.addSlashCommand({
    name: 'evo-goal',
    description: messages.message('goal'),
    argumentHint: '[objective]',
    context: 'agent',
    onSubmit({ args, agent, paseo, openPanel }) {
      focus(`${paseo.agents.ref(agent.id).address.serverId}:${agent.id}`, {
        section: 'goal',
        objective: args,
      });
      openPanel('goal');
    },
  });
  const removeBadge =
    typeof client.addWorkspaceRowBadgeItem === 'function' &&
    typeof WorkspaceRowBadge === 'function' &&
    typeof useAgents === 'function'
      ? client.addWorkspaceRowBadgeItem({
          id: 'workspace-badge',
          title: messages.message('workspaceBadge'),
          icon: 'Clock',
          Component: EvoWorkspaceBadge,
        })
      : () => {};
  const removeNotifications =
    typeof client.onNotificationOpen === 'function'
      ? client.onNotificationOpen(({ event, openScreen, navigation }) => {
          if (typeof event.data?.agentId === 'string') {
            navigation.openAgent({
              agentId: event.data.agentId,
              focusHost: true,
            });
          } else if (typeof event.data?.screenId === 'string') {
            openScreen({ screenId: event.data.screenId });
          } else {
            openScreen({ screenId: 'launches' });
          }
        })
      : () => {};
  const removeEntries = registerEntries(client);
  const removeLaunches = registerLaunches(client);
  return () => {
    removeLaunches();
    removeEntries();
    removeNotifications();
    removeBadge();
    clearClientState();
  };
}
