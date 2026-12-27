import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useComposer,
  useNewWorkspace,
  usePaseo,
  useRpc,
  useSettings,
  useTranslation,
  type PluginClientContext,
  type PluginComposerItemProps,
  type PluginNewWorkspaceItemProps,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from '@getpaseo/plugin/client';
import {
  Action,
  FlatList,
  Icon,
  Modal,
  ScrollView,
  SettingsCard,
  SettingsSelect,
  SidebarRow,
  TextInput,
  useToast,
} from '@getpaseo/plugin/client/ui';
import type { z } from 'zod';
import * as rpc from '../shared/contracts';
import {
  LaunchConfig,
  LaunchInput,
  LaunchNewWorkspace,
  launchRetriesStopped,
  type Launch,
  type LaunchBaseRef,
  type LaunchSummary,
} from '../shared/model';
import { localTime, parseLocalTime } from '../shared/time';
import { requestId } from './drafts';
import { useHostStatus, useOnHostOnline } from './connection';
import { errorMessages, messages, relativeMinutes, statusColors, useCopy } from './messages';
import { Button } from './panel';
import { QueueAction } from './queue';

const screenId = 'launches';
type Input = z.output<typeof LaunchInput>;
type TargetMode = 'existing-workspace' | 'new-workspace';
type WorkspaceMetadata = z.output<typeof LaunchNewWorkspace>['metadata'];
type NewWorkspaceSnapshot = {
  project: { id: string; name: string } | null;
  isolation: 'local' | 'worktree';
  baseRef: LaunchBaseRef | null;
  branch: string | null;
  metadata: WorkspaceMetadata;
};
type Draft = {
  requestId: string;
  text: string;
  config: z.output<typeof LaunchConfig>;
  targetMode: TargetMode;
  workspaceId?: string;
  projectId?: string;
  projectName?: string;
  isolation: 'local' | 'worktree';
  baseRef: LaunchBaseRef | null;
  branch: string;
  workspaceMetadata: WorkspaceMetadata;
  time?: string;
  pending?: Input;
};
type EditAction = z.output<typeof rpc.launchEdit.input>['action'];
type Appearance = Pick<PluginScreenProps, 'theme' | 'layout' | 'host'>;
type FoldKind = 'earlier' | 'archived';
type HistoryTargets = z.output<typeof rpc.launchHistory.input>['targets'];
type LaunchListRow =
  | { kind: 'section'; key: string; title: string; count: number; subtle?: boolean }
  | { kind: 'launch'; key: string; launch: LaunchSummary }
  | {
      kind: 'fold';
      key: string;
      fold: FoldKind;
      count: number;
      expanded: boolean;
      targets: HistoryTargets;
    };

function isFinishedLaunch(launch: Pick<LaunchSummary, 'status'>): boolean {
  return launch.status === 'started' || launch.status === 'canceled';
}

function launchActivityTime(launch: LaunchSummary): number {
  return launch.canceledAt ?? launch.startedAt ?? launch.at;
}

function buildLaunchRows({
  allLaunches,
  nowMs,
  locale,
  showEarlier,
  showArchived,
  c,
}: {
  allLaunches: readonly LaunchSummary[];
  nowMs: number;
  locale: string;
  showEarlier: boolean;
  showArchived: boolean;
  c: (zh: string, en: string) => string;
}): {
  rows: LaunchListRow[];
  hasPrimaryItems: boolean;
  hasAnyVisible: boolean;
  hasEarlier: boolean;
  hasArchived: boolean;
} {
  // Hide started entries whose Paseo conversation (or workspace) is already archived.
  const visible = allLaunches.filter(
    (launch) => !(launch.status === 'started' && launch.sessionArchived),
  );
  const active: LaunchSummary[] = [];
  const archived: LaunchSummary[] = [];
  const finished: LaunchSummary[] = [];

  for (const item of visible) {
    if (!isFinishedLaunch(item)) {
      active.push(item);
    } else if (item.archivedAt != null) {
      archived.push(item);
    } else {
      finished.push(item);
    }
  }

  active.sort((a, b) => {
    const aUrgent = a.status === 'unknown' || a.status === 'paused' || Boolean(a.problem) ? 0 : 1;
    const bUrgent = b.status === 'unknown' || b.status === 'paused' || Boolean(b.problem) ? 0 : 1;
    return aUrgent - bUrgent || a.at - b.at;
  });
  finished.sort((a, b) => launchActivityTime(b) - launchActivityTime(a));
  archived.sort(
    (a, b) => (b.archivedAt ?? launchActivityTime(b)) - (a.archivedAt ?? launchActivityTime(a)),
  );

  const todayStart = new Date(nowMs);
  todayStart.setHours(0, 0, 0, 0);
  const todayMs = todayStart.getTime();
  const yesterdayStart = new Date(todayStart);
  yesterdayStart.setDate(yesterdayStart.getDate() - 1);
  const yesterdayMs = yesterdayStart.getTime();
  const recentCutoff = new Date(todayStart);
  recentCutoff.setDate(recentCutoff.getDate() - 7);
  const recentMs = recentCutoff.getTime();

  const today: LaunchSummary[] = [];
  const yesterday: LaunchSummary[] = [];
  const recentWeek: LaunchSummary[] = [];
  const earlier: LaunchSummary[] = [];

  for (const item of finished) {
    const ts = launchActivityTime(item);
    if (ts >= todayMs) today.push(item);
    else if (ts >= yesterdayMs) yesterday.push(item);
    else if (ts >= recentMs) recentWeek.push(item);
    else earlier.push(item);
  }

  const rows: LaunchListRow[] = [];
  const pushSection = (key: string, title: string, items: readonly LaunchSummary[]) => {
    if (!items.length) return;
    rows.push({ kind: 'section', key: `section:${key}`, title, count: items.length });
    for (const launch of items) {
      rows.push({ kind: 'launch', key: launch.id, launch });
    }
  };

  pushSection('active', c('待启动', 'Scheduled'), active);
  pushSection('today', c('今天', 'Today'), today);
  pushSection('yesterday', c('昨天', 'Yesterday'), yesterday);
  pushSection('recent-7d', c('最近 7 天', 'Last 7 days'), recentWeek);

  if (earlier.length > 0) {
    rows.push({
      kind: 'fold',
      key: 'fold:earlier',
      fold: 'earlier',
      count: earlier.length,
      expanded: showEarlier,
      targets: earlier.map(({ id, revision }) => ({ id, revision })),
    });
    if (showEarlier) {
      const byMonth = new Map<string, { label: string; items: LaunchSummary[] }>();
      for (const item of earlier) {
        const d = new Date(launchActivityTime(item));
        const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        let group = byMonth.get(monthKey);
        if (!group) {
          group = {
            label: d.toLocaleDateString(locale, { year: 'numeric', month: 'long' }),
            items: [],
          };
          byMonth.set(monthKey, group);
        }
        group.items.push(item);
      }
      for (const [monthKey, group] of byMonth) {
        rows.push({
          kind: 'section',
          key: `section:earlier:${monthKey}`,
          title: group.label,
          count: group.items.length,
          subtle: true,
        });
        for (const launch of group.items) {
          rows.push({ kind: 'launch', key: launch.id, launch });
        }
      }
    }
  }

  if (archived.length > 0) {
    rows.push({
      kind: 'fold',
      key: 'fold:archived',
      fold: 'archived',
      count: archived.length,
      expanded: showArchived,
      targets: archived.map(({ id, revision }) => ({ id, revision })),
    });
    if (showArchived) {
      for (const launch of archived) {
        rows.push({ kind: 'launch', key: launch.id, launch });
      }
    }
  }

  const hasPrimaryItems =
    active.length > 0 || today.length > 0 || yesterday.length > 0 || recentWeek.length > 0;
  return {
    rows,
    hasPrimaryItems,
    hasAnyVisible: visible.length > 0,
    hasEarlier: earlier.length > 0,
    hasArchived: archived.length > 0,
  };
}

const NOOP_TOAST = { show() {}, error() {} };
const useSafeToast = typeof useToast === 'function' ? useToast : () => NOOP_TOAST;

export function useLaunchCounts(hostId: string) {
  const counts = useRpc(rpc.launchCounts);
  return useQuery({
    queryKey: ['evo-launch-counts', hostId],
    queryFn: () => counts({}),
    refetchInterval: 5000,
    retry: false,
  });
}

function formatBaseRefLabel(baseRef: LaunchBaseRef, zh: boolean): string {
  if (baseRef.type === 'change-request') {
    return zh ? `PR #${baseRef.number}` : `PR #${baseRef.number}`;
  }
  const short = baseRef.name.replace(/^refs\/remotes\//, '').replace(/^refs\/heads\//, '');
  return zh ? `基于 ${short}` : `From ${short}`;
}

function describeNewWorkspace(
  target: NonNullable<LaunchSummary['newWorkspace']>,
  zh: boolean,
): string {
  const parts: string[] = [zh ? '新建工作区' : 'New workspace'];
  parts.push(target.isolation === 'worktree' ? 'Worktree' : zh ? '本地目录' : 'Local');
  if (target.isolation === 'worktree') {
    if (target.baseRef?.type === 'change-request') {
      parts.push(`PR #${target.baseRef.number}`);
    } else {
      if (target.branch) parts.push(target.branch);
      else if (target.baseRef?.type === 'branch') {
        parts.push(formatBaseRefLabel(target.baseRef, zh));
      }
    }
  }
  return parts.join(' · ');
}

export function registerLaunches(client: PluginClientContext) {
  // Only the opaque review ID goes into the route. Keep prompts and settings in this installation.
  let draft: Draft | undefined;
  const newWorkspaceContexts = new Map<string, { token: symbol; value: NewWorkspaceSnapshot }>();

  const remove = [
    client.addComposerItem({
      id: 'schedule-launch',
      Component: function ScheduleLaunch({ host }: PluginComposerItemProps) {
        const composer = useComposer();
        const { t } = useTranslation(messages);
        if (composer.context !== 'draft' && composer.context !== 'new-workspace') return null;
        return (
          <Action
            icon="Clock"
            title={t('launch')}
            disabled={!composer.agent.provider}
            onPress={() => {
              const rawMeta = composer.agent.metadata;
              const hasMeta = Boolean(rawMeta && Object.keys(rawMeta).length > 0);
              const config = LaunchConfig.parse({
                provider: composer.agent.provider,
                model: composer.agent.model || null,
                mode: composer.agent.mode || null,
                thinking: composer.agent.thinking || null,
                options: composer.agent.options ?? {},
                ...(hasMeta ? { metadata: { ...rawMeta } } : {}),
              });
              const nw =
                composer.context === 'new-workspace'
                  ? newWorkspaceContexts.get(host.id)?.value
                  : undefined;
              draft = {
                requestId: requestId(),
                text: composer.prompt.trim(),
                config,
                targetMode:
                  composer.context === 'new-workspace' ? 'new-workspace' : 'existing-workspace',
                projectId: nw?.project?.id ?? '',
                projectName: nw?.project?.name ?? '',
                isolation: nw?.isolation ?? 'local',
                baseRef: nw?.baseRef ?? null,
                branch: nw?.branch ?? '',
                workspaceMetadata: nw?.metadata ? { ...nw.metadata } : {},
              };
              client.openScreen({ screenId, params: { draft: draft.requestId, hostId: host.id } });
            }}
          />
        );
      },
    }),
    client.addScreen({
      id: screenId,
      title: messages.message('launches'),
      Component: function ScheduledConversations(props) {
        const selected =
          props.params.draft === draft?.requestId && props.params.hostId === props.host.id
            ? draft
            : undefined;
        return (
          <LaunchScreen
            key={`${props.host.id}:${props.params.draft ?? ''}`}
            {...props}
            draft={selected}
          />
        );
      },
    }),
    client.addCommandCenterItem({
      id: screenId,
      icon: 'CalendarClock',
      title: messages.message('launches'),
      context: 'global',
      onSelect: ({ openScreen }) => openScreen({ screenId }),
    }),
  ];

  if (typeof client.addNewWorkspaceItem === 'function' && typeof useNewWorkspace === 'function') {
    remove.push(
      client.addNewWorkspaceItem({
        id: 'schedule-launch-context',
        Component: function ScheduleLaunchNewWorkspaceContext({
          host,
        }: PluginNewWorkspaceItemProps) {
          const setup = useNewWorkspace();
          const tokenRef = useRef<symbol | null>(null);
          if (!tokenRef.current) tokenRef.current = Symbol('new-workspace');
          const token = tokenRef.current;
          useEffect(() => {
            newWorkspaceContexts.set(host.id, {
              token,
              value: {
                project: setup.project ? { id: setup.project.id, name: setup.project.name } : null,
                isolation: setup.isolation,
                baseRef: setup.baseRef ? { ...setup.baseRef } : null,
                branch: setup.branch,
                metadata: { ...setup.metadata },
              },
            });
          }, [
            host.id,
            setup.baseRef,
            setup.branch,
            setup.isolation,
            setup.metadata,
            setup.project,
            token,
          ]);
          useEffect(() => {
            return () => {
              if (newWorkspaceContexts.get(host.id)?.token === token) {
                newWorkspaceContexts.delete(host.id);
              }
            };
          }, [host.id, token]);
          return null;
        },
      }),
    );
  }

  if (typeof client.addSidebarFooterItem === 'function' && typeof SidebarRow === 'function') {
    remove.push(
      client.addSidebarFooterItem({
        id: screenId,
        title: messages.message('launches'),
        Component: function LaunchesSidebarItem({
          host,
          currentScreen,
          openScreen,
        }: PluginSidebarItemProps) {
          const { t } = useTranslation(messages);
          const query = useLaunchCounts(host.id);
          const active = Object.values(query.data ?? {}).reduce(
            (total, group) => total + group.count,
            0,
          );
          if (!active) return null;
          return (
            <SidebarRow
              icon="CalendarClock"
              label={t('scheduledCount', { count: active })}
              active={currentScreen?.screenId === screenId}
              onPress={() => openScreen({ screenId })}
            />
          );
        },
      }),
    );
  }

  return () => {
    draft = undefined;
    newWorkspaceContexts.clear();
    remove.forEach((off) => off());
  };
}

function useLaunchStyles({ theme, layout }: Appearance) {
  return {
    body: { color: theme.colors.foreground, fontSize: 14, lineHeight: 21 },
    hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
    error: { color: theme.colors.statusDanger, fontSize: 13, lineHeight: 18 },
    row: {
      flexDirection: 'row' as const,
      flexWrap: 'wrap' as const,
      gap: 8,
      alignItems: 'center' as const,
    },
    card: {
      gap: 10,
      padding: layout.compact ? 12 : 14,
      borderRadius: 10,
      backgroundColor: theme.colors.surface1,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    field: {
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface0,
      paddingHorizontal: 10,
      paddingVertical: layout.compact ? 10 : 8,
      minHeight: layout.compact ? 42 : 40,
      minWidth: 0,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      fontSize: 14,
    },
  };
}

function TimeField({
  appearance,
  value,
  onChange,
  disabled,
}: {
  appearance: Appearance;
  value: string;
  onChange(value: string): void;
  disabled: boolean;
}) {
  const c = useCopy();
  const { locale } = useTranslation(messages);
  const styles = useLaunchStyles(appearance);
  const colors = statusColors(appearance.theme);
  const [preset, setPreset] = useState<string | null>(null);
  const parts = value.split(' ');
  const datePart = parts[0] ?? '';
  const timePart = parts[1] ?? '';

  let previewAt: number | null = null;
  let previewError: string | null = null;
  try {
    previewAt = parseLocalTime(value);
  } catch (e) {
    previewError = e instanceof Error ? e.message : 'Invalid time';
  }
  const rel =
    previewAt !== null ? relativeMinutes(previewAt, Date.now(), locale.startsWith('zh')) : null;

  return (
    <View style={{ gap: appearance.layout.compact ? 7 : 8 }}>
      <View style={{ ...styles.row, gap: appearance.layout.compact ? 5 : 8 }}>
        {[10, 30, 60, 120].map((minutes) => (
          <Button
            key={minutes}
            theme={appearance.theme}
            compact={appearance.layout.compact}
            busy={false}
            dense
            selected={preset === String(minutes)}
            disabled={disabled}
            title={c(`${minutes} 分钟后`, `In ${minutes} min`)}
            displayTitle={
              minutes === 60
                ? appearance.layout.compact
                  ? c('1小时', '+1h')
                  : c('1 小时后', 'In 1 hour')
                : minutes === 120
                  ? appearance.layout.compact
                    ? c('2小时', '+2h')
                    : c('2 小时后', 'In 2 hours')
                  : appearance.layout.compact
                    ? c(`${minutes}分`, `+${minutes}m`)
                    : undefined
            }
            action={() => {
              onChange(localTime(Date.now() + minutes * 60_000));
              setPreset(String(minutes));
            }}
          />
        ))}
        <Button
          theme={appearance.theme}
          compact={appearance.layout.compact}
          busy={false}
          dense
          selected={preset === 'tomorrow-9'}
          disabled={disabled}
          title={c('明早 9:00', 'Tomorrow 9:00')}
          displayTitle={appearance.layout.compact ? c('明早 9:00', 'Tmrw 9:00') : undefined}
          action={() => {
            const target = new Date();
            target.setDate(target.getDate() + 1);
            target.setHours(9, 0, 0, 0);
            onChange(localTime(target.getTime()));
            setPreset('tomorrow-9');
          }}
        />
      </View>
      <View style={{ ...styles.row, alignItems: 'flex-end' }}>
        <View style={{ flex: 1.35, minWidth: 132, gap: 4 }}>
          <Text numberOfLines={1} style={styles.hint}>
            {c('日期', 'Date')}
          </Text>
          <TextInput
            accessibilityLabel={c('开始日期', 'Start date')}
            value={datePart}
            onChangeText={(nextDate) => {
              onChange(`${nextDate} ${timePart}`);
              setPreset(null);
            }}
            editable={!disabled}
            autoCorrect={false}
            autoCapitalize="none"
            placeholder="YYYY-MM-DD"
            placeholderTextColor={appearance.theme.colors.foregroundMuted}
            style={styles.field}
          />
        </View>
        <View style={{ flex: 1, minWidth: 100, gap: 4 }}>
          <Text numberOfLines={1} style={styles.hint}>
            {c('时间（本地）', 'Time (local)')}
          </Text>
          <TextInput
            accessibilityLabel={c('开始时间', 'Start time')}
            value={timePart}
            onChangeText={(nextTime) => {
              onChange(`${datePart} ${nextTime}`);
              setPreset(null);
            }}
            editable={!disabled}
            autoCorrect={false}
            autoCapitalize="none"
            placeholder="HH:mm"
            placeholderTextColor={appearance.theme.colors.foregroundMuted}
            style={styles.field}
          />
        </View>
      </View>
      {previewError || (previewAt !== null && previewAt <= Date.now()) || rel ? (
        <Text
          style={{
            ...styles.hint,
            color:
              previewError || (previewAt !== null && previewAt <= Date.now())
                ? colors.danger
                : appearance.theme.colors.foregroundMuted,
          }}
        >
          {previewError
            ? c('使用 YYYY-MM-DD HH:mm 格式', 'Use YYYY-MM-DD HH:mm')
            : previewAt !== null && previewAt <= Date.now()
              ? c('请选择未来时间', 'Choose a future time')
              : rel}
        </Text>
      ) : null}
    </View>
  );
}

function LaunchForm({
  appearance,
  draft,
  onSaved,
}: {
  appearance: Appearance;
  draft: Draft;
  onSaved(): void;
}) {
  const c = useCopy();
  const { locale } = useTranslation(messages);
  const zh = locale.startsWith('zh');
  const toast = useSafeToast();
  const styles = useLaunchStyles(appearance);
  const paseo = usePaseo();
  const submit = useRpc(rpc.launchSubmit);
  const supportsProjects = typeof paseo.projects?.list === 'function';
  const pendingExisting =
    draft.pending && 'workspaceId' in draft.pending ? draft.pending : undefined;
  const pendingNewWorkspace =
    draft.pending && 'newWorkspace' in draft.pending ? draft.pending.newWorkspace : undefined;

  const [targetMode, setTargetMode] = useState<TargetMode>(() =>
    pendingNewWorkspace
      ? 'new-workspace'
      : pendingExisting
        ? 'existing-workspace'
        : supportsProjects
          ? draft.targetMode
          : 'existing-workspace',
  );
  const [workspaceId, setWorkspaceId] = useState(
    pendingExisting?.workspaceId ?? draft.workspaceId ?? '',
  );
  const [projectId, setProjectId] = useState(
    pendingNewWorkspace?.projectId ?? draft.projectId ?? '',
  );
  const [isolation, setIsolation] = useState<'local' | 'worktree'>(
    pendingNewWorkspace?.isolation ?? draft.isolation ?? 'local',
  );
  const [baseRef, setBaseRef] = useState<LaunchBaseRef | null>(
    pendingNewWorkspace?.baseRef ?? draft.baseRef ?? null,
  );
  const [branch, setBranch] = useState(pendingNewWorkspace?.branch ?? draft.branch ?? '');
  const [text, setText] = useState(() => draft.pending?.text ?? draft.text);
  const [time, setTime] = useState(
    () => draft.time ?? localTime(draft.pending?.at ?? Date.now() + 30 * 60_000),
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  const workspacesQuery = useQuery({
    queryKey: ['evo-launch-workspaces', draft.requestId],
    queryFn: async () => {
      const workspaces = [];
      const visited = new Set<string>();
      let cursor: string | undefined;
      do {
        const { entries, pageInfo } = await paseo.workspaces.list({
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const item of entries) {
          if (!item.workspaceDirectory || item.archivingAt || item.background || item.internal)
            continue;
          workspaces.push({
            value: item.id,
            label: `${item.projectDisplayName} / ${item.name}`,
            directory: item.workspaceDirectory,
          });
        }
        cursor = pageInfo.nextCursor ?? undefined;
        if (cursor && visited.has(cursor))
          throw new Error('Workspace listing did not make progress');
        if (cursor) visited.add(cursor);
      } while (cursor);
      return workspaces;
    },
    enabled: targetMode === 'existing-workspace',
    retry: false,
    refetchInterval: (q) => (q.state.status === 'error' ? 3000 : false),
  });

  const projectsQuery = useQuery({
    queryKey: ['evo-launch-projects', draft.requestId],
    queryFn: async () => {
      const { projects } = await paseo.projects.list();
      return projects
        .filter((item) => Boolean(item.projectId && item.projectRootPath))
        .map((item) => ({
          value: item.projectId,
          label: item.projectDisplayName || item.projectRootPath,
          rootPath: item.projectRootPath,
          kind: item.projectKind,
        }));
    },
    enabled: supportsProjects && targetMode === 'new-workspace',
    retry: false,
    refetchInterval: (q) => (q.state.status === 'error' ? 3000 : false),
  });

  useOnHostOnline(appearance.host.id, () => {
    if (targetMode === 'existing-workspace') void workspacesQuery.refetch();
    else if (supportsProjects) void projectsQuery.refetch();
  });

  const workspace = workspacesQuery.data?.find(({ value }) => value === workspaceId);
  const project = projectsQuery.data?.find(({ value }) => value === projectId);
  const canUseWorktree = !project || project.kind === 'git';
  const effectiveIsolation: 'local' | 'worktree' = canUseWorktree ? isolation : 'local';
  const locked = busy || Boolean(draft.pending);
  const { provider, model, mode: agentMode, thinking, options } = draft.config;
  const chips = [provider, model, agentMode, thinking].filter((x): x is string => Boolean(x));

  function chooseTargetMode(next: TargetMode) {
    draft.targetMode = next;
    setTargetMode(next);
    setError('');
  }
  function chooseWorkspace(id: string) {
    draft.workspaceId = id;
    setWorkspaceId(id);
  }
  function chooseProject(id: string) {
    if (id !== draft.projectId) {
      draft.baseRef = null;
      setBaseRef(null);
    }
    draft.projectId = id;
    const found = projectsQuery.data?.find((item) => item.value === id);
    draft.projectName = found?.label ?? '';
    setProjectId(id);
    if (found && found.kind !== 'git' && isolation === 'worktree') {
      draft.isolation = 'local';
      setIsolation('local');
    }
  }
  function chooseIsolation(next: 'local' | 'worktree') {
    draft.isolation = next;
    setIsolation(next);
  }

  const targetReady =
    Boolean(draft.pending) ||
    (targetMode === 'new-workspace' ? Boolean(project) : Boolean(workspace));
  const canSubmit = Boolean(draft.pending) || (targetReady && text.trim().length > 0);

  async function save() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      if (!draft.pending) {
        const trimmedText = text.trim();
        if (!trimmedText) throw new Error(c('请输入首条消息', 'Enter the first message'));
        const at = parseLocalTime(time);
        if (targetMode === 'new-workspace') {
          if (!project) throw new Error(c('请选择目标项目', 'Select a target project'));
          const trimmedBranch = branch.trim();
          draft.pending = LaunchInput.parse({
            requestId: draft.requestId,
            text: trimmedText,
            config: draft.config,
            newWorkspace: {
              projectId: project.value,
              projectName: project.label,
              rootPath: project.rootPath,
              isolation: effectiveIsolation,
              baseRef: effectiveIsolation === 'worktree' ? baseRef : null,
              branch:
                effectiveIsolation === 'worktree' &&
                baseRef?.type !== 'change-request' &&
                trimmedBranch
                  ? trimmedBranch
                  : null,
              metadata: draft.workspaceMetadata,
            },
            at,
          });
        } else {
          if (!workspace) throw new Error(c('请选择目标工作区', 'Select a target workspace'));
          draft.pending = LaunchInput.parse({
            requestId: draft.requestId,
            text: trimmedText,
            config: draft.config,
            workspaceId: workspace.value,
            directory: workspace.directory,
            at,
          });
        }
      }
      const result = await submit(draft.pending);
      if ('rejected' in result) {
        draft.pending = undefined;
        throw new Error(result.rejected);
      }
      toast.show(c('已保存定时新对话', 'Scheduled conversation saved'), { variant: 'success' });
      onSaved();
    } catch (cause) {
      setError(
        draft.pending
          ? c(
              '保存结果待确认。重试会核对同一条任务。',
              'Save unconfirmed. Retry checks the same schedule.',
            )
          : cause instanceof Error
            ? cause.message
            : c('无法保存定时任务', 'Could not save the schedule'),
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const activeQuery = targetMode === 'new-workspace' ? projectsQuery : workspacesQuery;
  const targetCardContent =
    targetMode === 'new-workspace' ? (
      <View style={{ gap: 10 }}>
        <SettingsSelect
          label={c('目标项目', 'Target project')}
          hint={pendingNewWorkspace?.rootPath ?? project?.rootPath ?? undefined}
          options={[
            { value: '', label: c('选择项目', 'Choose a project') },
            ...(projectsQuery.data ?? []),
          ]}
          value={projectId}
          onValueChange={chooseProject}
          disabled={locked || !projectsQuery.data?.length}
        />
        <View style={{ gap: 6, paddingHorizontal: typeof SettingsCard === 'function' ? 12 : 0 }}>
          <Text style={styles.hint}>{c('工作区隔离方式', 'Workspace isolation')}</Text>
          <View style={styles.row}>
            <Button
              theme={appearance.theme}
              compact={appearance.layout.compact}
              busy={false}
              dense
              selected={effectiveIsolation === 'local'}
              disabled={locked}
              title={c('本地目录', 'Local')}
              action={() => chooseIsolation('local')}
            />
            <Button
              theme={appearance.theme}
              compact={appearance.layout.compact}
              busy={false}
              dense
              selected={effectiveIsolation === 'worktree'}
              disabled={locked || !canUseWorktree}
              title="Worktree"
              action={() => chooseIsolation('worktree')}
            />
          </View>
          {effectiveIsolation === 'worktree' ? (
            <View style={{ gap: 8, paddingTop: 2 }}>
              {baseRef ? (
                <View style={styles.row}>
                  <View
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                      borderRadius: 6,
                      backgroundColor: appearance.theme.colors.surface2,
                    }}
                  >
                    <Text style={styles.hint}>{formatBaseRefLabel(baseRef, zh)}</Text>
                  </View>
                  {!locked ? (
                    <Button
                      theme={appearance.theme}
                      compact={appearance.layout.compact}
                      busy={false}
                      dense
                      title={c('使用默认基准', 'Use default base')}
                      action={() => {
                        draft.baseRef = null;
                        setBaseRef(null);
                      }}
                    />
                  ) : null}
                </View>
              ) : null}
              {baseRef?.type !== 'change-request' ? (
                <View style={{ gap: 4, paddingBottom: typeof SettingsCard === 'function' ? 8 : 0 }}>
                  <Text style={styles.hint}>
                    {c('新分支名称（可选）', 'Branch name (optional)')}
                  </Text>
                  <TextInput
                    accessibilityLabel={c('新分支名称', 'Branch name')}
                    value={branch}
                    onChangeText={(next) => {
                      draft.branch = next;
                      setBranch(next);
                    }}
                    editable={!locked}
                    autoCorrect={false}
                    autoCapitalize="none"
                    placeholder={c('留空由 Paseo 自动命名', 'Leave blank to let Paseo name it')}
                    placeholderTextColor={appearance.theme.colors.foregroundMuted}
                    style={styles.field}
                  />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      </View>
    ) : (
      <>
        <SettingsSelect
          label={c('目标工作区', 'Target workspace')}
          hint={pendingExisting?.directory ?? workspace?.directory ?? undefined}
          options={[
            { value: '', label: c('选择工作区', 'Choose a workspace') },
            ...(workspacesQuery.data ?? []),
          ]}
          value={workspaceId}
          onValueChange={chooseWorkspace}
          disabled={locked || !workspacesQuery.data?.length}
        />
        {typeof SettingsCard !== 'function' && (workspace || pendingExisting) ? (
          <Text selectable style={styles.hint}>
            {pendingExisting?.directory ?? workspace?.directory}
          </Text>
        ) : null}
      </>
    );

  return (
    <View style={{ gap: 12 }}>
      <View style={styles.row}>
        <Icon name="CalendarClock" size={16} color={appearance.theme.colors.accent} />
        <Text accessibilityRole="header" style={{ ...styles.body, fontWeight: '600' }}>
          {c('定时开始新对话', 'Schedule new conversation')}
        </Text>
      </View>

      {supportsProjects ? (
        <View style={styles.row}>
          <Button
            theme={appearance.theme}
            compact={appearance.layout.compact}
            busy={false}
            dense
            selected={targetMode === 'new-workspace'}
            disabled={locked}
            title={c('新建工作区', 'New workspace')}
            action={() => chooseTargetMode('new-workspace')}
          />
          <Button
            theme={appearance.theme}
            compact={appearance.layout.compact}
            busy={false}
            dense
            selected={targetMode === 'existing-workspace'}
            disabled={locked}
            title={c('已有工作区', 'Existing workspace')}
            action={() => chooseTargetMode('existing-workspace')}
          />
        </View>
      ) : null}

      {typeof SettingsCard === 'function' ? (
        <SettingsCard>{targetCardContent}</SettingsCard>
      ) : (
        <View style={styles.card}>{targetCardContent}</View>
      )}

      {activeQuery.isError ? (
        <Text style={styles.hint}>
          {c('主机连接已断开，正在重连…', 'Host disconnected, reconnecting…')}
        </Text>
      ) : activeQuery.isPending || !activeQuery.data?.length ? (
        <Text style={styles.hint}>
          {activeQuery.isPending
            ? targetMode === 'new-workspace'
              ? c('正在加载项目…', 'Loading projects…')
              : c('正在加载工作区…', 'Loading workspaces…')
            : targetMode === 'new-workspace'
              ? c('此主机没有可用的项目', 'No projects are available on this host')
              : c('此主机没有可用的工作区', 'No workspaces are available on this host')}
        </Text>
      ) : null}

      <View style={styles.card}>
        <TimeField
          appearance={appearance}
          value={time}
          onChange={(value) => {
            draft.time = value;
            setTime(value);
          }}
          disabled={locked}
        />

        {chips.length ? (
          <View style={styles.row}>
            {chips.map((chip, idx) => (
              <View
                key={`${idx}:${chip}`}
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 5,
                  backgroundColor: appearance.theme.colors.surface2,
                }}
              >
                <Text style={styles.hint}>{chip}</Text>
              </View>
            ))}
          </View>
        ) : null}
        {Object.keys(options).length ? (
          <Text selectable style={styles.hint}>
            {JSON.stringify(options)}
          </Text>
        ) : null}

        <View style={{ gap: 4 }}>
          <Text style={styles.hint}>{c('首条消息', 'First message')}</Text>
          <TextInput
            accessibilityLabel={c('首条消息', 'First message')}
            value={text}
            onChangeText={(next) => {
              draft.text = next;
              setText(next);
            }}
            editable={!locked}
            multiline
            maxLength={16000}
            placeholder={c('输入定时发送的首条消息…', 'Enter the first message to send…')}
            placeholderTextColor={appearance.theme.colors.foregroundMuted}
            style={{
              ...styles.field,
              minHeight: appearance.layout.compact ? 76 : 84,
              maxHeight: appearance.layout.compact ? 140 : 220,
              textAlignVertical: 'top',
            }}
          />
        </View>

        {error ? (
          <Text accessibilityLiveRegion="polite" style={styles.error}>
            {error}
          </Text>
        ) : null}
        <Button
          theme={appearance.theme}
          compact={appearance.layout.compact}
          fullWidth={appearance.layout.compact}
          busy={busy}
          primary
          disabled={!canSubmit}
          title={
            draft.pending ? c('重试保存', 'Retry save') : c('确认定时开始', 'Confirm schedule')
          }
          action={() => void save()}
        />
      </View>
    </View>
  );
}

function LaunchCard({
  appearance,
  launch,
  onChange,
  onOpen,
}: {
  appearance: Appearance;
  launch: LaunchSummary;
  onChange(action: EditAction, details?: { text: string; at: number }): Promise<Launch>;
  onOpen?: () => void;
}) {
  const c = useCopy();
  const { locale } = useTranslation(messages);
  const toast = useSafeToast();
  const styles = useLaunchStyles(appearance);
  const colors = statusColors(appearance.theme);
  const read = useRpc(rpc.launchRead);
  const [editor, setEditor] = useState<LaunchSummary>();
  const [text, setText] = useState('');
  const [time, setTime] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const running = useRef(false);

  async function openEditor() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      const current = await read({ id: launch.id });
      if (current.revision !== launch.revision)
        throw new Error(
          c('任务已更改，请重新打开编辑', 'The schedule changed. Reopen the editor.'),
        );
      setText(current.text);
      setTime(localTime(current.at));
      setEditor(launch);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : c('无法读取任务', 'Could not read the schedule'),
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function change(action: EditAction) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      if (action === 'update') {
        if (editor?.revision !== launch.revision)
          throw new Error(
            c('任务已更改，请重新打开编辑', 'The schedule changed. Reopen the editor.'),
          );
        await onChange('update', { text: text.trim(), at: parseLocalTime(time) });
        setEditor(undefined);
        toast.show(c('已保存修改', 'Changes saved'), { variant: 'success' });
      } else {
        const result = await onChange(action);
        if (action === 'check' && result.status === 'unknown')
          setError(c('仍无法确认首条消息已发送', 'The first message could not be confirmed'));
        else if (action === 'retry' && result.status === 'scheduled')
          toast.show(c('已安排用原消息重试一次', 'Scheduled one retry with the original message'), {
            variant: 'info',
          });
        else if (action === 'cancel')
          toast.show(
            launch.recoveryAttempts
              ? c(
                  '已停止重试，请核对会话是否已启动',
                  'Retries stopped. Check whether the conversation started.',
                )
              : c('已撤回定时新对话', 'Schedule withdrawn'),
            { variant: 'info' },
          );
        else if ((action === 'check' || action === 'retry') && result.status === 'started')
          toast.show(c('已确认会话已启动', 'Conversation confirmed started'), {
            variant: 'success',
          });
        else if (action === 'archive') toast.show(c('已归档记录', 'Archived'), { variant: 'info' });
        else if (action === 'unarchive')
          toast.show(c('已移出归档', 'Unarchived'), { variant: 'info' });
        else if (action === 'delete') toast.show(c('已删除记录', 'Deleted'), { variant: 'info' });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : c('操作失败', 'Action failed'));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const stopped = launchRetriesStopped(launch);
  const labels = {
    scheduled: c('已安排', 'Scheduled'),
    paused: c('待重新安排', 'Awaiting rescheduling'),
    starting: c('正在启动', 'Starting'),
    started: c('已启动', 'Started'),
    unknown: stopped ? c('待处理', 'Needs attention') : c('确认中', 'Confirming'),
    canceled: launch.recoveryAttempts
      ? c('已停止重试', 'Retries stopped')
      : c('已撤回', 'Withdrawn'),
  };
  const badgeColor =
    launch.status === 'started'
      ? colors.success
      : launch.problem === 'connection' || launch.status === 'unknown'
        ? colors.warning
        : launch.problem
          ? colors.danger
          : appearance.theme.colors.accent;

  const problem = launch.problem
    ? {
        workspace: c('目标工作区或项目不可用', 'Target workspace or project unavailable'),
        connection: c('等待主机重连', 'Waiting to reconnect'),
        permission: c(
          '主机拒绝了创建请求，请检查工作区权限',
          'Creation denied. Check workspace permissions.',
        ),
        unconfirmed: stopped
          ? c(
              '自动重试已停止，仍在核对首条消息。',
              'Automatic retries stopped. Still checking for the first message.',
            )
          : c('等待确认启动结果', 'Confirming start'),
      }[launch.problem]
    : null;
  const problemColor =
    launch.problem === 'connection' || launch.problem === 'unconfirmed'
      ? colors.warning
      : colors.danger;

  const actionProps = {
    theme: appearance.theme,
    compact: appearance.layout.compact,
    disabled: busy,
  };
  const archived = launch.archivedAt != null;
  const compact = appearance.layout.compact;
  const editorFields = editor ? (
    <>
      <TextInput
        accessibilityLabel={c('首条消息', 'First message')}
        value={text}
        onChangeText={setText}
        editable={!busy}
        multiline
        maxLength={16000}
        style={{
          ...styles.field,
          minHeight: compact ? 76 : 88,
          maxHeight: compact ? 120 : 180,
          textAlignVertical: 'top',
        }}
      />
      <TimeField appearance={appearance} value={time} onChange={setTime} disabled={busy} />
    </>
  ) : null;
  const editorActions = editor ? (
    <>
      {error ? (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {error}
        </Text>
      ) : null}
      <Button
        {...actionProps}
        fullWidth={compact}
        busy={busy}
        primary
        disabled={!text.trim()}
        title={c('保存修改', 'Save changes')}
        action={() => void change('update')}
      />
    </>
  ) : null;
  const editable = launch.status === 'scheduled' || launch.status === 'paused';
  const cancelLabel = launch.recoveryAttempts
    ? c('停止重试', 'Stop retries')
    : c('撤回', 'Withdraw');

  return (
    <View style={styles.card}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <Text style={{ ...styles.body, fontWeight: '600', flex: 1, minWidth: 0 }} numberOfLines={1}>
          {launch.workspaceName}
        </Text>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 5,
            flexShrink: 0,
            paddingHorizontal: 7,
            paddingVertical: 2,
            borderRadius: 5,
            backgroundColor: appearance.theme.colors.surface2,
          }}
        >
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: badgeColor }} />
          <Text style={{ color: badgeColor, fontSize: 11, lineHeight: 16, fontWeight: '500' }}>
            {labels[launch.status]}
          </Text>
        </View>
      </View>

      <View style={styles.row}>
        <Icon name="Clock" size={13} color={appearance.theme.colors.foregroundMuted} />
        <Text style={styles.hint}>
          {new Date(launchActivityTime(launch)).toLocaleString(locale, {
            dateStyle: 'medium',
            timeStyle: 'short',
          })}
        </Text>
        {launch.newWorkspace ? (
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: appearance.theme.colors.surface2,
            }}
          >
            <Text style={styles.hint}>
              {describeNewWorkspace(launch.newWorkspace, locale.startsWith('zh'))}
            </Text>
          </View>
        ) : null}
        {archived ? (
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: appearance.theme.colors.surface2,
            }}
          >
            <Text style={styles.hint}>{c('已归档', 'Archived')}</Text>
          </View>
        ) : null}
      </View>

      <Text selectable numberOfLines={3} style={styles.body}>
        {launch.preview}
      </Text>
      {problem ? <Text style={{ ...styles.hint, color: problemColor }}>{problem}</Text> : null}
      {error && !editor ? (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {error}
        </Text>
      ) : null}
      <View style={styles.row}>
        {editable ? (
          <>
            {!launch.recoveryAttempts ? (
              <QueueAction
                {...actionProps}
                icon="Pencil"
                title={c('编辑', 'Edit')}
                label={c('编辑', 'Edit')}
                onPress={() => void openEditor()}
              />
            ) : null}
            <QueueAction
              {...actionProps}
              icon="X"
              title={cancelLabel}
              label={cancelLabel}
              onPress={() => void change('cancel')}
            />
          </>
        ) : null}
        {launch.status === 'unknown' ? (
          <QueueAction
            {...actionProps}
            icon="RefreshCw"
            title={c('核对结果', 'Check result')}
            label={c('核对结果', 'Check result')}
            onPress={() => void change('check')}
          />
        ) : null}
        {stopped && launch.serverId === appearance.host.id ? (
          <>
            <QueueAction
              {...actionProps}
              icon="RotateCw"
              title={c('核对并重试一次', 'Check and retry once')}
              label={c('核对并重试一次', 'Check and retry once')}
              onPress={() => void change('retry')}
            />
            <QueueAction
              {...actionProps}
              icon="X"
              title={c('停止核对', 'Stop checking')}
              label={c('停止核对', 'Stop checking')}
              onPress={() => void change('cancel')}
            />
          </>
        ) : null}
        {launch.status === 'started' && onOpen ? (
          <QueueAction
            {...actionProps}
            icon="MessageCircle"
            title={c('打开对话', 'Open conversation')}
            label={c('打开对话', 'Open conversation')}
            onPress={onOpen}
          />
        ) : null}
        {isFinishedLaunch(launch) ? (
          <>
            <QueueAction
              {...actionProps}
              icon={archived ? 'ArchiveRestore' : 'Archive'}
              title={archived ? c('取消归档', 'Unarchive') : c('归档', 'Archive')}
              label={archived ? c('取消归档', 'Unarchive') : c('归档', 'Archive')}
              onPress={() => void change(archived ? 'unarchive' : 'archive')}
            />
            <QueueAction
              {...actionProps}
              icon="Trash2"
              title={c('删除', 'Delete')}
              label={c('删除', 'Delete')}
              onPress={() => void change('delete')}
            />
          </>
        ) : null}
      </View>

      {editor ? (
        <Modal
          title={c('编辑定时对话', 'Edit scheduled conversation')}
          open
          onOpenChange={(open) => {
            if (!open && !busy) setEditor(undefined);
          }}
        >
          {compact ? (
            <Modal.Content
              scrollable={false}
              contentContainerStyle={{ padding: 0, gap: 0, flex: 1, minHeight: 0 }}
            >
              <ScrollView
                style={{ flex: 1, minHeight: 0 }}
                contentContainerStyle={{ padding: 16, paddingBottom: 12, gap: 12 }}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
              >
                {editorFields}
              </ScrollView>
              <View
                style={{
                  flexShrink: 0,
                  paddingHorizontal: 16,
                  paddingTop: 10,
                  paddingBottom: 12,
                  gap: 8,
                  borderTopWidth: 1,
                  borderTopColor: appearance.theme.colors.border,
                }}
              >
                {editorActions}
              </View>
            </Modal.Content>
          ) : (
            <Modal.Content contentContainerStyle={{ padding: 24, gap: 14 }}>
              {editorFields}
              {editorActions}
            </Modal.Content>
          )}
        </Modal>
      ) : null}
    </View>
  );
}

function LaunchScreen({ draft, ...props }: PluginScreenProps & { draft?: Draft }) {
  const c = useCopy();
  const { locale } = useTranslation(messages);
  const toast = useSafeToast();
  const queryClient = useQueryClient();
  const styles = useLaunchStyles(props);
  const list = useRpc(rpc.launchList),
    edit = useRpc(rpc.launchEdit),
    manageHistory = useRpc(rpc.launchHistory),
    connect = useRpc(rpc.launchConnect);
  const settings = useSettings(rpc.connection);
  const [home, setHome] = useState('~/.paseo');
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const [saved, setSaved] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [confirmClear, setConfirmClear] = useState<Extract<LaunchListRow, { kind: 'fold' }> | null>(
    null,
  );
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const query = useQuery({
    queryKey: ['evo-launches', props.host.id],
    queryFn: () => list({}),
    refetchInterval: 3000,
    retry: false,
  });
  const hostStatus = useHostStatus(props.host.id);
  useOnHostOnline(props.host.id, () => {
    void query.refetch();
    void queryClient.invalidateQueries({ queryKey: ['evo-launch-counts', props.host.id] });
  });
  const autoSaved = useRef<string | null>(null);
  useEffect(() => {
    const detected = query.data?.autoDetected;
    const key = detected ? `${detected.serverId}:${detected.home}` : null;
    if (
      detected &&
      key &&
      settings.status === 'ready' &&
      !settings.values.home &&
      !settings.saving &&
      autoSaved.current !== key
    ) {
      autoSaved.current = key;
      void settings
        .save(detected, settings.revision)
        .then((ok) => {
          if (!ok && autoSaved.current === key) autoSaved.current = null;
        })
        .catch(() => {
          if (autoSaved.current === key) autoSaved.current = null;
        });
    }
  }, [query.data?.autoDetected, settings]);
  const allLaunches = query.data?.launches ?? [];
  const draftSaved = saved || allLaunches.some(({ requestId }) => requestId === draft?.requestId);
  const { rows, hasPrimaryItems, hasAnyVisible, hasEarlier, hasArchived } = buildLaunchRows({
    allLaunches,
    nowMs: query.data?.now ?? Date.now(),
    locale,
    showEarlier,
    showArchived,
    c,
  });
  useEffect(() => {
    if (!hasEarlier && showEarlier) setShowEarlier(false);
    if (!hasArchived && showArchived) setShowArchived(false);
    if (confirmClear && !(confirmClear.fold === 'earlier' ? hasEarlier : hasArchived)) {
      setConfirmClear(null);
    }
  }, [hasEarlier, hasArchived, showEarlier, showArchived, confirmClear]);

  async function runHistoryBatch(targets: HistoryTargets, action: 'archive' | 'delete') {
    if (!targets.length || historyBusy) return;
    setHistoryBusy(true);
    setHistoryError('');
    try {
      const { affected } = await manageHistory({ targets, action });
      setConfirmClear(null);
      if (affected > 0) {
        toast.show(
          action === 'archive'
            ? c(`已归档 ${affected} 条记录`, `Archived ${affected} records`)
            : c(`已删除 ${affected} 条记录`, `Deleted ${affected} records`),
          { variant: 'info' },
        );
      }
      if (affected !== targets.length) {
        toast.show(c('已跳过其他设备上变更的记录', 'Skipped records that changed elsewhere'), {
          variant: 'info',
        });
      }
      await queryClient.invalidateQueries({ queryKey: ['evo-launches', props.host.id] });
    } catch (cause) {
      setHistoryError(cause instanceof Error ? cause.message : c('操作失败', 'Action failed'));
    } finally {
      setHistoryBusy(false);
    }
  }

  const hostOffline =
    hostStatus === 'offline' || hostStatus === 'connecting' || hostStatus === 'idle';
  const serverStatus = query.data
    ? (query.data.connectionStatus ?? (query.data.connected ? 'connected' : 'unconfigured'))
    : null;
  const isConnecting = serverStatus === 'connecting';
  const isReconnecting = serverStatus === 'reconnecting' || hostOffline || query.isError;
  const isUnconfigured = serverStatus === 'unconfigured';
  const serverErrorText =
    query.data?.errorCode && errorMessages[query.data.errorCode]
      ? c(...errorMessages[query.data.errorCode])
      : query.data?.error || '';
  const fatalError = serverStatus === 'error' ? serverErrorText : '';
  const showSetupForm =
    !query.isPending &&
    !hostOffline &&
    !query.isError &&
    (isUnconfigured ||
      (serverStatus === 'error' &&
        ['wrong-daemon', 'unsafe-home', 'settings-invalid'].includes(query.data?.errorCode ?? '')));
  const statusNotice =
    !query.isPending && (isConnecting || isReconnecting)
      ? isConnecting && !hostOffline && !query.isError
        ? c('正在连接主机…', 'Connecting to host…')
        : c('主机连接已断开，正在重连…', 'Host disconnected, reconnecting…')
      : '';

  const hasHeaderContent = Boolean(
    (query.isPending && !query.data) ||
      statusNotice ||
      historyError ||
      (fatalError && !showSetupForm) ||
      showSetupForm ||
      (query.data?.connected &&
        (draft || draftSaved || props.params.draft || !hasAnyVisible || !hasPrimaryItems)),
  );
  const columnStyle = {
    width: '100%' as const,
    maxWidth: 720,
    alignSelf: 'center' as const,
  };

  return (
    <FlatList
      style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
      data={rows}
      keyExtractor={(row) => row.key}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerStyle={{
        padding: props.layout.compact ? 12 : 24,
        paddingBottom: 28,
        gap: 12,
      }}
      ListHeaderComponent={
        hasHeaderContent ? (
          <View style={{ ...columnStyle, gap: 12 }}>
            {query.isPending && !query.data ? (
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  padding: 12,
                  borderRadius: 8,
                  backgroundColor: props.theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: props.theme.colors.border,
                }}
              >
                <Icon name="RefreshCw" size={14} color={props.theme.colors.foregroundMuted} />
                <Text style={styles.hint}>{c('正在连接主机…', 'Connecting to host…')}</Text>
              </View>
            ) : null}
            {statusNotice ? (
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  padding: 12,
                  borderRadius: 8,
                  backgroundColor: props.theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: props.theme.colors.border,
                }}
              >
                <Icon name="RefreshCw" size={14} color={statusColors(props.theme).warning} />
                <Text style={{ ...styles.hint, flex: 1, color: props.theme.colors.foreground }}>
                  {statusNotice}
                </Text>
              </View>
            ) : null}
            {historyError ? (
              <View
                style={{
                  padding: 10,
                  borderRadius: 8,
                  backgroundColor: props.theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: statusColors(props.theme).danger,
                }}
              >
                <Text selectable style={styles.error}>
                  {historyError}
                </Text>
              </View>
            ) : null}
            {fatalError && !showSetupForm ? (
              <View
                style={{
                  padding: 12,
                  borderRadius: 8,
                  backgroundColor: props.theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: statusColors(props.theme).danger,
                }}
              >
                <Text selectable style={styles.error}>
                  {fatalError}
                </Text>
              </View>
            ) : null}
            {showSetupForm ? (
              <View style={styles.card}>
                <Text style={styles.body}>{c('连接当前主机', 'Connect this host')}</Text>
                <TextInput
                  accessibilityLabel="Paseo home"
                  value={home}
                  onChangeText={setHome}
                  editable={!connecting}
                  autoCorrect={false}
                  autoCapitalize="none"
                  placeholder="~/.paseo"
                  placeholderTextColor={props.theme.colors.foregroundMuted}
                  style={styles.field}
                />
                {connectionError || fatalError ? (
                  <Text style={styles.error}>{connectionError || fatalError}</Text>
                ) : null}
                <Button
                  theme={props.theme}
                  compact={props.layout.compact}
                  fullWidth={props.layout.compact}
                  busy={connecting}
                  primary
                  disabled={settings.status !== 'ready' || settings.saving}
                  title={c('连接', 'Connect')}
                  action={() => {
                    if (settings.status !== 'ready') return;
                    setConnecting(true);
                    setConnectionError('');
                    void connect({ home })
                      .then((binding) => settings.save(binding, settings.revision))
                      .then((ok) => {
                        if (!ok)
                          throw new Error(c('无法保存连接设置', 'Could not save the connection'));
                        toast.show(c('已连接到当前主机', 'Connected to host'), {
                          variant: 'success',
                        });
                        return query.refetch();
                      })
                      .catch((error: unknown) =>
                        setConnectionError(
                          error instanceof Error
                            ? error.message
                            : c('连接失败', 'Connection failed'),
                        ),
                      )
                      .finally(() => setConnecting(false));
                  }}
                />
              </View>
            ) : query.data?.connected ? (
              draft && !draftSaved ? (
                <LaunchForm
                  appearance={props}
                  draft={draft}
                  onSaved={() => {
                    setSaved(true);
                    void queryClient.invalidateQueries({
                      queryKey: ['evo-launches', props.host.id],
                    });
                    void queryClient.invalidateQueries({
                      queryKey: ['evo-launch-counts', props.host.id],
                    });
                  }}
                />
              ) : draftSaved ? (
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    padding: 12,
                    borderRadius: 8,
                    backgroundColor: props.theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: props.theme.colors.border,
                  }}
                >
                  <Icon name="Check" size={15} color={statusColors(props.theme).success} />
                  <Text accessibilityLiveRegion="polite" style={styles.body}>
                    {c('已保存定时任务', 'Schedule saved')}
                  </Text>
                </View>
              ) : props.params.draft ? (
                <Text style={styles.hint}>
                  {c(
                    '请返回原新对话重新打开定时确认',
                    'Return to the original draft to review a schedule',
                  )}
                </Text>
              ) : !hasAnyVisible ? (
                <View style={{ ...styles.card, alignItems: 'center', paddingVertical: 28 }}>
                  <Icon name="CalendarClock" size={20} color={props.theme.colors.foregroundMuted} />
                  <Text style={styles.hint}>
                    {c('没有定时新对话', 'No conversations scheduled')}
                  </Text>
                  <Text style={{ ...styles.hint, textAlign: 'center' }}>
                    {c(
                      '在新建工作区或新会话输入框中点击「定时开始」即可安排',
                      'Use "Schedule start" in the New workspace or draft composer to schedule one',
                    )}
                  </Text>
                </View>
              ) : !hasPrimaryItems ? (
                <View style={{ ...styles.card, alignItems: 'center', paddingVertical: 20 }}>
                  <Icon name="CalendarClock" size={18} color={props.theme.colors.foregroundMuted} />
                  <Text style={styles.hint}>
                    {c('近期没有定时新对话', 'No upcoming or recent scheduled conversations')}
                  </Text>
                </View>
              ) : null
            ) : null}
          </View>
        ) : null
      }
      renderItem={({ item: row }) => {
        if (row.kind === 'section') {
          return (
            <View
              style={{
                ...columnStyle,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 7,
                paddingTop: row.subtle ? 2 : 4,
              }}
            >
              <Text
                accessibilityRole="header"
                style={{
                  color: row.subtle
                    ? props.theme.colors.foregroundMuted
                    : props.theme.colors.foreground,
                  fontSize: 12,
                  lineHeight: 16,
                  fontWeight: '600',
                }}
              >
                {row.title}
              </Text>
              <View
                style={{
                  minWidth: 18,
                  height: 18,
                  paddingHorizontal: 5,
                  borderRadius: 4,
                  backgroundColor: props.theme.colors.surface2,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Text
                  style={{
                    color: props.theme.colors.foregroundMuted,
                    fontSize: 11,
                    lineHeight: 14,
                    textAlign: 'center',
                  }}
                >
                  {row.count}
                </Text>
              </View>
            </View>
          );
        }

        if (row.kind === 'fold') {
          const isEarlier = row.fold === 'earlier';
          const toggleLabel = isEarlier
            ? c(`更早 (${row.count})`, `Earlier (${row.count})`)
            : c(`已归档 (${row.count})`, `Archived (${row.count})`);
          const toggleTitle = isEarlier
            ? row.expanded
              ? c('收起更早记录', 'Hide earlier history')
              : c('展开更早记录', 'Show earlier history')
            : row.expanded
              ? c('收起已归档记录', 'Hide archived history')
              : c('展开已归档记录', 'Show archived history');
          // A polling refresh must never add new records to a pending deletion.
          const confirming = confirmClear?.fold === row.fold ? confirmClear : null;
          return (
            <View
              style={{
                ...columnStyle,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
                paddingTop: 6,
                borderTopWidth: 1,
                borderTopColor: props.theme.colors.border,
              }}
            >
              <QueueAction
                theme={props.theme}
                compact={props.layout.compact}
                icon={row.expanded ? 'ChevronUp' : isEarlier ? 'History' : 'Archive'}
                title={toggleTitle}
                label={toggleLabel}
                expanded={row.expanded}
                disabled={historyBusy}
                onPress={() => {
                  setConfirmClear(null);
                  if (isEarlier) setShowEarlier((prev) => !prev);
                  else setShowArchived((prev) => !prev);
                }}
              />
              {row.expanded ? (
                confirming ? (
                  <View style={styles.row}>
                    <Text style={styles.hint}>
                      {c(
                        `确认删除 ${confirming.count} 条记录？`,
                        `Delete ${confirming.count} records?`,
                      )}
                    </Text>
                    <QueueAction
                      theme={props.theme}
                      compact={props.layout.compact}
                      icon="Trash2"
                      title={c('确认删除', 'Confirm delete')}
                      label={c('确认删除', 'Confirm delete')}
                      disabled={historyBusy}
                      onPress={() => void runHistoryBatch(confirming.targets, 'delete')}
                    />
                    <QueueAction
                      theme={props.theme}
                      compact={props.layout.compact}
                      title={c('取消', 'Cancel')}
                      label={c('取消', 'Cancel')}
                      disabled={historyBusy}
                      onPress={() => setConfirmClear(null)}
                    />
                  </View>
                ) : (
                  <View style={styles.row}>
                    {isEarlier ? (
                      <QueueAction
                        theme={props.theme}
                        compact={props.layout.compact}
                        icon="Archive"
                        title={c('全部归档', 'Archive all')}
                        label={c('全部归档', 'Archive all')}
                        disabled={historyBusy}
                        onPress={() => void runHistoryBatch(row.targets, 'archive')}
                      />
                    ) : null}
                    <QueueAction
                      theme={props.theme}
                      compact={props.layout.compact}
                      icon="Trash2"
                      title={
                        isEarlier
                          ? c('清空更早记录', 'Clear earlier')
                          : c('清空已归档', 'Clear archived')
                      }
                      label={
                        isEarlier
                          ? c('清空更早记录', 'Clear earlier')
                          : c('清空已归档', 'Clear archived')
                      }
                      disabled={historyBusy}
                      onPress={() => setConfirmClear(row)}
                    />
                  </View>
                )
              ) : null}
            </View>
          );
        }

        const item = row.launch;
        return (
          <View style={columnStyle}>
            <LaunchCard
              appearance={props}
              launch={item}
              onOpen={
                props.navigation && item.serverId === props.host.id
                  ? () =>
                      props.navigation?.openAgent({
                        agentId: item.agentId,
                        serverId: props.host.id,
                        ...(props.navigation.supportsFocusHost ? { focusHost: true } : {}),
                      })
                  : undefined
              }
              onChange={async (action, details) => {
                try {
                  const { launch } = await edit({
                    id: item.id,
                    revision: item.revision,
                    action,
                    details,
                  });
                  return launch;
                } finally {
                  void queryClient.invalidateQueries({
                    queryKey: ['evo-launch-counts', props.host.id],
                  });
                  await queryClient.invalidateQueries({
                    queryKey: ['evo-launches', props.host.id],
                  });
                }
              }}
            />
          </View>
        );
      }}
    />
  );
}
