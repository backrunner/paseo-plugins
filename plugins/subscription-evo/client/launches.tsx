import { useRef, useState } from 'react';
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
import { messages, relativeMinutes, statusColors, useCopy } from './messages';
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
type Appearance = Pick<PluginScreenProps, 'theme' | 'layout'>;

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

function useLaunchStyles({ theme }: Appearance) {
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
      padding: 14,
      borderRadius: 10,
      backgroundColor: theme.colors.surface1,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    field: {
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface0,
      padding: 10,
      minHeight: 40,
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
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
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
        <View style={{ flex: 1, minWidth: 132, gap: 4 }}>
          <Text style={styles.hint}>{c('日期', 'Date')}</Text>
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
        <View style={{ width: 112, gap: 4 }}>
          <Text style={styles.hint}>{c('时间（本地）', 'Time (local)')}</Text>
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
            : rel
              ? `${zone} · ${rel}`
              : zone}
      </Text>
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
    <View style={styles.card}>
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
        <>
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
        </>
      )}

      {query.isError ? (
        <QueueAction
          {...appearance}
          compact={appearance.layout.compact}
          title={c('重试加载工作区', 'Retry loading workspaces')}
          label={c('重试加载工作区', 'Retry loading workspaces')}
          onPress={() => void query.refetch()}
        />
      ) : query.isPending || !query.data?.length ? (
        <Text style={styles.hint}>
          {query.isPending
            ? c('正在加载工作区…', 'Loading workspaces…')
            : c('此主机没有可用的工作区', 'No workspaces are available on this host')}
        </Text>
      ) : null}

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

      <Text style={styles.hint}>
        {c(
          '只安排以上纯文本。原草稿和附件仍留在原输入框。',
          'Only the text above will be scheduled. The original draft and attachments stay in the composer.',
        )}
      </Text>
      {error ? (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {error}
        </Text>
      ) : null}
      <Button
        {...appearance}
        compact={appearance.layout.compact}
        busy={busy}
        primary
        disabled={!workspace && !draft.pending}
        title={draft.pending ? c('重试保存', 'Retry save') : c('确认定时开始', 'Confirm schedule')}
        action={() => void save()}
      />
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
          toast.show(c('已撤回定时新对话', 'Schedule withdrawn'), { variant: 'info' });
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
    unknown: c('启动待确认', 'Start unconfirmed'),
    canceled: c('已撤回', 'Withdrawn'),
  };
  const badgeColor =
    launch.status === 'started'
      ? colors.success
      : launch.status === 'unknown' || launch.problem
        ? colors.danger
        : appearance.theme.colors.accent;

  const problem = launch.problem
    ? {
        workspace: c('目标工作区已变更或不可用', 'The target workspace changed or is unavailable'),
        connection: c('未能连接主机以启动对话', 'Could not connect to the host to start'),
        unconfirmed: c('请核对会话及首条消息', 'Check the conversation and first message'),
      }[launch.problem]
    : null;

  const actionProps = {
    theme: appearance.theme,
    compact: appearance.layout.compact,
    disabled: busy,
  };
  const editable = launch.status === 'scheduled' || launch.status === 'paused';

  return (
    <View style={styles.card}>
      <View style={{ ...styles.row, justifyContent: 'space-between' }}>
        <Text style={{ ...styles.body, fontWeight: '600', flex: 1 }} numberOfLines={1}>
          {launch.workspaceName}
        </Text>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 5,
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
      {problem ? <Text style={{ ...styles.hint, color: colors.danger }}>{problem}</Text> : null}
      {error && !editor ? (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {error}
        </Text>
      ) : null}
      <View style={styles.row}>
        {editable ? (
          <>
            <QueueAction
              {...actionProps}
              icon="Pencil"
              title={c('编辑', 'Edit')}
              label={c('编辑', 'Edit')}
              onPress={() => void openEditor()}
            />
            <QueueAction
              {...actionProps}
              icon="X"
              title={c('撤回', 'Withdraw')}
              label={c('撤回', 'Withdraw')}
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
          <Modal.Content>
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
  const [home, setHome] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const [saved, setSaved] = useState(false);
  const query = useQuery({
    queryKey: ['evo-launches', props.host.id],
    queryFn: () => list({}),
    refetchInterval: 3000,
    retry: false,
  });
  const launches = (query.data?.launches ?? []).slice().reverse();
  const draftSaved = saved || launches.some(({ requestId }) => requestId === draft?.requestId);

  return (
    <FlatList
      style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
      data={launches}
      keyExtractor={(launch) => launch.id}
      contentContainerStyle={{
        padding: props.layout.compact ? 12 : 24,
        gap: 12,
        width: '100%',
        maxWidth: 720,
        alignSelf: 'center',
      }}
      ListHeaderComponent={
        <View style={{ gap: 12 }}>
          {query.isError ? (
            <QueueAction
              theme={props.theme}
              compact={props.layout.compact}
              title={c('重新加载任务', 'Reload schedules')}
              label={c('重新加载任务', 'Reload schedules')}
              onPress={() => void query.refetch()}
            />
          ) : query.isPending ? (
            <Text style={styles.hint}>{c('正在加载任务…', 'Loading schedules…')}</Text>
          ) : !query.data.connected ? (
            <View style={styles.card}>
              <Text style={styles.body}>
                {c('连接到此主机的 Paseo home', 'Connect to the Paseo home on this host')}
              </Text>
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
              {connectionError || query.data.error ? (
                <Text style={styles.error}>{connectionError || query.data.error}</Text>
              ) : null}
              <Button
                theme={props.theme}
                compact={props.layout.compact}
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
                        error instanceof Error ? error.message : c('连接失败', 'Connection failed'),
                      ),
                    )
                    .finally(() => setConnecting(false));
                }}
              />
            </View>
          ) : draft && !draftSaved ? (
            <LaunchForm
              appearance={props}
              draft={draft}
              onSaved={() => {
                setSaved(true);
                void queryClient.invalidateQueries({ queryKey: ['evo-launches', props.host.id] });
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
              <Text style={styles.hint}>{c('没有定时新对话', 'No conversations scheduled')}</Text>
              <Text style={{ ...styles.hint, textAlign: 'center' }}>
                {c(
                  '在工作区新建对话输入框中填写首条消息后，点击「定时开始」即可在指定时间自动新建对话。',
                  'Draft a first message in a new conversation and choose Schedule start to launch it at a chosen time.',
                )}
              </Text>
            </View>
          ) : null}
        </View>
      }
      renderItem={({ item }) => (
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
      )}
    />
  );
}
