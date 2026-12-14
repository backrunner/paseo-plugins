import {
  useAgents,
  useSettings,
  useTranslation,
  type PluginWorkspaceRowBadgeItemProps,
} from '@getpaseo/plugin/client';
import { WorkspaceRowBadge, type WorkspaceRowBadgeTone } from '@getpaseo/plugin/client/ui';
import {
  DEFAULT_GOAL_PLUGIN_CONFIG,
  SUMMARY_METADATA_KEY,
  goalPluginSettings,
  parseMetadataSummary,
} from '../shared/contracts';
import { GOAL_STATUS_ICONS } from './icons';
import { messages } from './messages';

export function WorkspaceGoalRowBadge({ host, workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(goalPluginSettings);
  const showBadge =
    settings.status === 'ready'
      ? settings.values.showWorkspaceBadge
      : DEFAULT_GOAL_PLUGIN_CONFIG.showWorkspaceBadge;

  const groups = useAgents({
    hosts: [host.id],
    where: (agent) => agent.workspaceId === workspaceId && !agent.background,
    groupBy: (agent) => {
      const summary = parseMetadataSummary(agent.metadata[SUMMARY_METADATA_KEY]);
      if (!summary || !summary.hasGoal || !summary.state) return 'none';
      if (
        summary.state === 'complete' &&
        (summary.followUpAfterComplete || summary.footerDismissed || agent.status === 'running')
      ) {
        return 'none';
      }
      const progressSuffix =
        summary.checklistTotal > 0 ? `${summary.checklistDone}/${summary.checklistTotal}` : '';
      return {
        key: `${summary.state}:${progressSuffix}`,
        title: progressSuffix,
      };
    },
  });

  if (!showBadge) return null;

  let blockedCount = 0;
  let activeCount = 0;
  let activeProgress = '';
  let pausedCount = 0;
  let completeCount = 0;

  for (const group of groups) {
    if (group.key === 'none' || group.items.length === 0) continue;
    const [state, progress] = group.key.split(':');
    if (state === 'blocked' || state === 'usage_limited' || state === 'budget_limited') {
      blockedCount += group.items.length;
    } else if (state === 'active') {
      activeCount += group.items.length;
      if (!activeProgress && progress) activeProgress = progress;
    } else if (state === 'paused') {
      pausedCount += group.items.length;
    } else if (state === 'complete') {
      completeCount += group.items.length;
    }
  }

  if (blockedCount > 0) {
    const label = blockedCount > 1 ? `${t('pillBlocked')} · ${blockedCount}` : t('pillBlocked');
    return (
      <WorkspaceRowBadge
        icon={GOAL_STATUS_ICONS.blocked}
        label={label}
        tone={'danger' satisfies WorkspaceRowBadgeTone}
      />
    );
  }

  if (activeCount > 0) {
    const label =
      activeCount > 1
        ? `${t('pillEmpty')} · ${activeCount}`
        : activeProgress
          ? activeProgress
          : t('stateActive');
    return (
      <WorkspaceRowBadge
        icon={GOAL_STATUS_ICONS.active}
        label={label}
        tone={'info' satisfies WorkspaceRowBadgeTone}
      />
    );
  }

  if (pausedCount > 0) {
    return (
      <WorkspaceRowBadge
        icon={GOAL_STATUS_ICONS.paused}
        label={t('pillPaused')}
        tone={'warning' satisfies WorkspaceRowBadgeTone}
      />
    );
  }

  if (completeCount > 0) {
    return (
      <WorkspaceRowBadge
        icon={GOAL_STATUS_ICONS.complete}
        label={t('pillDone')}
        tone={'success' satisfies WorkspaceRowBadgeTone}
      />
    );
  }

  return null;
}
