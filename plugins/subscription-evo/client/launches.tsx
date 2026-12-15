import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useComposer,
  usePaseo,
  useRpc,
  useSettings,
  useTranslation,
  type PluginClientContext,
  type PluginComposerItemProps,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from '@getpaseo/plugin/client';
import {
  Action,
  FlatList,
  Icon,
  Modal,
  SettingsCard,
  SettingsSelect,
  SidebarRow,
  TextInput,
  useToast,
} from '@getpaseo/plugin/client/ui';
import type { z } from 'zod';
import * as rpc from '../shared/contracts';
import { LaunchConfig, LaunchInput, type Launch, type LaunchSummary } from '../shared/model';
import { localTime, parseLocalTime } from '../shared/time';
import { requestId } from './drafts';
import { useHostStatus, useOnHostOnline } from './connection';
import { errorMessages, messages, relativeMinutes, statusColors, useCopy } from './messages';
import { Button } from './panel';
import { QueueAction } from './queue';

const screenId = 'launches';
type Input = z.output<typeof LaunchInput>;
type Draft = Pick<Input, 'requestId' | 'config' | 'text'> & {
  workspaceId?: string;
  time?: string;
  pending?: Input;
};
type EditAction = z.output<typeof rpc.launchEdit.input>['action'];
type Appearance = Pick<PluginScreenProps, 'theme' | 'layout' | 'host'>;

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

export function registerLaunches(client: PluginClientContext) {
  // Only the opaque review ID goes into the route. Keep prompts and settings in this installation.
  let draft: Draft | undefined;
  const remove = [
    client.addComposerItem({
      id: 'schedule-launch',
      Component: function ScheduleLaunch({ host }: PluginComposerItemProps) {
        const composer = useComposer();
        const { t } = useTranslation(messages);
        if (composer.context !== 'draft') return null;
        const text = composer.prompt.trim();
        return (
          <Action
            icon="Clock"
            title={t('launch')}
            disabled={!text || !composer.agent.provider}
            onPress={() => {
              const config = LaunchConfig.parse({
                provider: composer.agent.provider,
                model: composer.agent.model || null,
                mode: composer.agent.mode || null,
                thinking: composer.agent.thinking || null,
                options: composer.agent.options ?? {},
              });
              draft = { requestId: requestId(), text, config };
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
    <View style={{ gap: 8 }}>
      <View style={styles.row}>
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
                ? c('1 小时后', 'In 1 hour')
                : minutes === 120
                  ? c('2 小时后', 'In 2 hours')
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
  const toast = useSafeToast();
  const styles = useLaunchStyles(appearance);
  const paseo = usePaseo();
  const submit = useRpc(rpc.launchSubmit);
  const [workspaceId, setWorkspaceId] = useState(
    draft.pending?.workspaceId ?? draft.workspaceId ?? '',
  );
  const [time, setTime] = useState(
    () => draft.time ?? localTime(draft.pending?.at ?? Date.now() + 30 * 60_000),
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const query = useQuery({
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
    retry: false,
    refetchInterval: (q) => (q.state.status === 'error' ? 3000 : false),
  });
  useOnHostOnline(appearance.host.id, () => {
    void query.refetch();
  });
  const workspace = query.data?.find(({ value }) => value === workspaceId);
  const locked = busy || Boolean(draft.pending);
  const { provider, model, mode: agentMode, thinking, options } = draft.config;
  const chips = [provider, model, agentMode, thinking].filter((x): x is string => Boolean(x));
  function chooseWorkspace(id: string) {
    draft.workspaceId = id;
    setWorkspaceId(id);
  }

  async function save() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      if (!draft.pending) {
        if (!workspace) throw new Error(c('请选择目标工作区', 'Select a target workspace'));
        const at = parseLocalTime(time);
        draft.pending = LaunchInput.parse({
          requestId: draft.requestId,
          text: draft.text,
          config: draft.config,
          workspaceId: workspace.value,
          directory: workspace.directory,
          at,
        });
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

  return (
    <View style={{ gap: 12 }}>
      <View style={styles.row}>
        <Icon name="CalendarClock" size={16} color={appearance.theme.colors.accent} />
        <Text accessibilityRole="header" style={{ ...styles.body, fontWeight: '600' }}>
          {c('定时开始新对话', 'Schedule new conversation')}
        </Text>
      </View>

      {typeof SettingsCard === 'function' ? (
        <SettingsCard>
          <SettingsSelect
            label={c('目标工作区', 'Target workspace')}
            hint={draft.pending?.directory ?? workspace?.directory ?? undefined}
            options={[
              { value: '', label: c('选择工作区', 'Choose a workspace') },
              ...(query.data ?? []),
            ]}
            value={workspaceId}
            onValueChange={chooseWorkspace}
            disabled={locked || !query.data?.length}
          />
        </SettingsCard>
      ) : (
        <View style={styles.card}>
          <SettingsSelect
            label={c('目标工作区', 'Target workspace')}
            options={[
              { value: '', label: c('选择工作区', 'Choose a workspace') },
              ...(query.data ?? []),
            ]}
            value={workspaceId}
            onValueChange={chooseWorkspace}
            disabled={locked || !query.data?.length}
          />
          {workspace || draft.pending ? (
            <Text selectable style={styles.hint}>
              {draft.pending?.directory ?? workspace?.directory}
            </Text>
          ) : null}
        </View>
      )}

      {query.isError ? (
        <Text style={styles.hint}>
          {c('主机连接已断开，正在重连…', 'Host disconnected, reconnecting…')}
        </Text>
      ) : query.isPending || !query.data?.length ? (
        <Text style={styles.hint}>
          {query.isPending
            ? c('正在加载工作区…', 'Loading workspaces…')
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

        <View
          style={{
            padding: 10,
            borderRadius: 8,
            backgroundColor: appearance.theme.colors.surface0,
            borderWidth: 1,
            borderColor: appearance.theme.colors.border,
            gap: 4,
          }}
        >
          <Text style={styles.hint}>{c('首条消息', 'First message')}</Text>
          <Text selectable style={styles.body}>
            {draft.text}
          </Text>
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
          disabled={!workspace && !draft.pending}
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
        else if (action === 'check' && result.status === 'started')
          toast.show(c('已确认会话已启动', 'Conversation confirmed started'), {
            variant: 'success',
          });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : c('操作失败', 'Action failed'));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const labels = {
    scheduled: c('已安排', 'Scheduled'),
    paused: c('待重新安排', 'Awaiting rescheduling'),
    starting: c('正在启动', 'Starting'),
    started: c('已启动', 'Started'),
    unknown: c('确认中', 'Confirming'),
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
        workspace: c('目标工作区不可用', 'Target workspace unavailable'),
        connection: c('等待主机重连', 'Waiting to reconnect'),
        unconfirmed: c('等待确认启动结果', 'Confirming start'),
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
          {new Date(launch.at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}
        </Text>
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
        {launch.status === 'started' && onOpen ? (
          <QueueAction
            {...actionProps}
            icon="MessageCircle"
            title={c('打开对话', 'Open conversation')}
            label={c('打开对话', 'Open conversation')}
            onPress={onOpen}
          />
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
          <Modal.Content
            contentContainerStyle={{
              padding: appearance.layout.compact ? 16 : 24,
              gap: 14,
            }}
          >
            <TextInput
              accessibilityLabel={c('首条消息', 'First message')}
              value={text}
              onChangeText={setText}
              editable={!busy}
              multiline
              maxLength={16000}
              style={{ ...styles.field, minHeight: 88, textAlignVertical: 'top' }}
            />
            <TimeField appearance={appearance} value={time} onChange={setTime} disabled={busy} />
            {error ? (
              <Text accessibilityLiveRegion="polite" style={styles.error}>
                {error}
              </Text>
            ) : null}
            <Button
              {...actionProps}
              fullWidth={appearance.layout.compact}
              busy={busy}
              primary
              disabled={!text.trim()}
              title={c('保存修改', 'Save changes')}
              action={() => void change('update')}
            />
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

function LaunchScreen({ draft, ...props }: PluginScreenProps & { draft?: Draft }) {
  const c = useCopy();
  const toast = useSafeToast();
  const queryClient = useQueryClient();
  const styles = useLaunchStyles(props);
  const list = useRpc(rpc.launchList),
    edit = useRpc(rpc.launchEdit),
    connect = useRpc(rpc.launchConnect);
  const settings = useSettings(rpc.connection);
  const [home, setHome] = useState('~/.paseo');
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const [saved, setSaved] = useState(false);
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
  const launches = (query.data?.launches ?? []).slice().reverse();
  const draftSaved = saved || launches.some(({ requestId }) => requestId === draft?.requestId);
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
      (fatalError && !showSetupForm) ||
      showSetupForm ||
      (query.data?.connected && (draft || draftSaved || props.params.draft || !launches.length)),
  );
  const columnStyle = {
    width: '100%' as const,
    maxWidth: 720,
    alignSelf: 'center' as const,
  };

  return (
    <FlatList
      style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
      data={launches}
      keyExtractor={(launch) => launch.id}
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
              ) : !launches.length ? (
                <View style={{ ...styles.card, alignItems: 'center', paddingVertical: 28 }}>
                  <Icon name="CalendarClock" size={20} color={props.theme.colors.foregroundMuted} />
                  <Text style={styles.hint}>
                    {c('没有定时新对话', 'No conversations scheduled')}
                  </Text>
                </View>
              ) : null
            ) : null}
          </View>
        ) : null
      }
      renderItem={({ item }) => (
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
                await queryClient.invalidateQueries({ queryKey: ['evo-launches', props.host.id] });
              }
            }}
          />
        </View>
      )}
    />
  );
}
