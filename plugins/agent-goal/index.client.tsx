import type { PluginClientContext } from '@getpaseo/plugin/client';
import { goalMutateRpc } from './shared/contracts';
import { GoalChatFooterCard } from './client/chat-footer';
import { GoalComposerPillItem } from './client/composer-pill';
import { GOAL_STATUS_ICONS } from './client/icons';
import { faultMessageKey } from './client/labels';
import { messages } from './client/messages';
import { GoalDetailScreen, GoalInspectorPanel, WorkspaceGoalsPanel } from './client/panels';
import { GoalSettingsScreen } from './client/settings';
import { WorkspaceGoalRowBadge } from './client/workspace-badge';

export default function contribute(client: PluginClientContext) {
  const cleanups: (() => void)[] = [];

  cleanups.push(
    client.addScreen({
      id: 'goal-detail',
      title: messages.message('screenTitle'),
      Component: GoalDetailScreen,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: 'preferences',
      title: messages.message('settingsTitle'),
      icon: GOAL_STATUS_ICONS.active,
      Component: GoalSettingsScreen,
    }),
  );

  cleanups.push(
    client.addAgentPanel({
      id: 'goal-inspector',
      title: messages.message('inspectorPanelTitle'),
      icon: GOAL_STATUS_ICONS.active,
      locations: ['workspace', 'explorer'],
      minWidth: 340,
      Component: GoalInspectorPanel,
    }),
  );

  cleanups.push(
    client.addWorkspacePanel({
      id: 'workspace-goals',
      title: messages.message('workspacePanelTitle'),
      icon: GOAL_STATUS_ICONS.idle,
      locations: ['workspace', 'explorer'],
      minWidth: 360,
      Component: WorkspaceGoalsPanel,
    }),
  );

  if (client.addComposerPillItem) {
    cleanups.push(
      client.addComposerPillItem({
        id: 'goal-pill',
        title: messages.message('pillTitle'),
        Component: GoalComposerPillItem,
      }),
    );
  }

  if (client.addChatFooterItem) {
    cleanups.push(
      client.addChatFooterItem({
        id: 'goal-footer',
        Component: GoalChatFooterCard,
      }),
    );
  }

  if (client.addWorkspaceRowBadgeItem) {
    cleanups.push(
      client.addWorkspaceRowBadgeItem({
        id: 'workspace-goal-badge',
        title: messages.message('badgeTitle'),
        icon: GOAL_STATUS_ICONS.active,
        Component: WorkspaceGoalRowBadge,
      }),
    );
  }

  if (client.addAction && client.addKeybinding) {
    cleanups.push(
      client.addAction({
        id: 'goal.open-inspector',
        title: messages.message('actionOpenInspector'),
        icon: GOAL_STATUS_ICONS.active,
        context: 'agent',
        run({ agent, workspaceLayout }) {
          workspaceLayout.open(
            { panelId: 'goal-inspector', params: { agentId: agent.id } },
            { placement: { type: 'beside' } },
          );
        },
      }),
    );

    cleanups.push(
      client.addAction({
        id: 'goal.open-workspace-overview',
        title: messages.message('actionOpenWorkspaceGoals'),
        icon: GOAL_STATUS_ICONS.idle,
        context: 'workspace',
        run({ workspaceLayout }) {
          workspaceLayout.open({ panelId: 'workspace-goals' });
        },
      }),
    );

    cleanups.push(
      client.addAction({
        id: 'goal.save',
        title: messages.message('actionSaveGoal'),
        context: 'global',
      }),
    );
    cleanups.push(
      client.addAction({
        id: 'goal.toggle-pause',
        title: messages.message('actionTogglePause'),
        context: 'global',
      }),
    );
    cleanups.push(
      client.addAction({
        id: 'goal.edit',
        title: messages.message('actionEditGoal'),
        context: 'global',
      }),
    );
    cleanups.push(
      client.addAction({
        id: 'goal.refresh',
        title: messages.message('actionRefreshGoal'),
        context: 'global',
      }),
    );

    cleanups.push(
      client.addKeybinding({
        action: 'goal.open-inspector',
        combo: 'Mod+Shift+G',
      }),
    );
    cleanups.push(
      client.addKeybinding({
        action: 'goal.save',
        combo: 'Mod+Enter',
        when: { scope: 'goal-editor' },
      }),
    );
    cleanups.push(
      client.addKeybinding({
        action: 'goal.toggle-pause',
        combo: 'P',
        when: { scope: 'goal-surface' },
      }),
    );
    cleanups.push(
      client.addKeybinding({
        action: 'goal.edit',
        combo: 'E',
        when: { scope: 'goal-surface' },
      }),
    );
    cleanups.push(
      client.addKeybinding({
        action: 'goal.refresh',
        combo: 'R',
        when: { scope: 'goal-surface' },
      }),
    );

    cleanups.push(
      client.addCommandCenterItem({
        id: 'cmd-open-inspector',
        action: 'goal.open-inspector',
        keywords: [
          'goal',
          'task',
          'objective',
          'milestone',
          'timer',
          'codex',
          'claude',
          'antigravity',
        ],
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: 'cmd-open-workspace-goals',
        action: 'goal.open-workspace-overview',
        keywords: ['goal', 'workspace', 'overview', 'milestones'],
      }),
    );
  } else {
    cleanups.push(
      client.addCommandCenterItem({
        id: 'cmd-open-inspector',
        title: messages.message('actionOpenInspector'),
        icon: GOAL_STATUS_ICONS.active,
        context: 'agent',
        keywords: ['goal', 'task', 'objective', 'milestone'],
        onSelect({ agent, workspaceLayout }) {
          workspaceLayout.open(
            { panelId: 'goal-inspector', params: { agentId: agent.id } },
            { placement: { type: 'beside' } },
          );
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: 'cmd-open-workspace-goals',
        title: messages.message('actionOpenWorkspaceGoals'),
        icon: GOAL_STATUS_ICONS.idle,
        context: 'workspace',
        keywords: ['goal', 'workspace', 'overview'],
        onSelect({ workspaceLayout }) {
          workspaceLayout.open({ panelId: 'workspace-goals' });
        },
      }),
    );
  }

  cleanups.push(
    client.addSlashCommand({
      name: 'goal-panel',
      description: messages.message('slashDescription'),
      argumentHint: messages.message('slashArgHint'),
      context: 'agent',
      async onSubmit({ args, agent, rpc, workspaceLayout }) {
        const trimmed = args.trim();
        if (trimmed) {
          const result = await rpc(goalMutateRpc, {
            agentId: agent.id,
            operation: { type: 'start', objective: trimmed },
          });
          if (!result.ok) throw new Error(client.i18n.t(messages, faultMessageKey(result.fault)));
        }
        workspaceLayout.open(
          { panelId: 'goal-inspector', params: { agentId: agent.id } },
          { placement: { type: 'beside' } },
        );
      },
    }),
  );

  if (typeof client.onNotificationOpen === 'function') {
    cleanups.push(
      client.onNotificationOpen(({ event, openScreen, navigation }) => {
        const agentId = typeof event.data?.agentId === 'string' ? event.data.agentId : undefined;
        if (agentId && navigation?.openAgent) {
          navigation.openAgent({ agentId, focusHost: true });
        } else if (agentId) {
          openScreen({ screenId: 'goal-detail', params: { agentId } });
        }
      }),
    );
  }

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]();
    }
  };
}
