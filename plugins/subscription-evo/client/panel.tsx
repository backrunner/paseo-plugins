import {
  Component,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Pressable, Text, View } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useAgent,
  useComposers,
  usePaseo,
  useRpc,
  useSettings,
  useTranslation,
  type PluginAgentPanelProps,
  type PluginButtonContentProps,
  type PluginSurfaceProps,
} from '@getpaseo/plugin/client';
import {
  Icon,
  ScrollView,
  TextInput,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  SettingsInput,
  copyText,
  useToast,
} from '@getpaseo/plugin/client/ui';
import * as api from '../shared/contracts';
import {
  freshPolicy,
  Policy,
  Trigger as TriggerSchema,
  type Job,
  type Trigger,
} from '../shared/model';
import {
  drafts,
  requestId,
  getFocus,
  subscribeFocus,
  queueChanged,
  editorDrafts,
  editingDrafts,
  keepEditorDraft,
  keepEditingDraft,
  type EditorDraft,
  type Section,
} from './drafts';
import { localTime, parseLocalTime } from '../shared/time';
import { useHostStatus, useOnHostOnline } from './connection';
import {
  errorMessages,
  messages,
  reasons,
  relativeMinutes,
  statusColors,
  useCopy,
} from './messages';
import { SendMode } from './send-mode';
import { QueueHeader, QueueList, QueueAction } from './queue';

const EMPTY_COMPOSERS: readonly { prompt: string }[] = [];
const NOOP_TOAST = { show() {}, error() {} };
const useSafeToast = typeof useToast === 'function' ? useToast : () => NOOP_TOAST;
const useSafeComposers = typeof useComposers === 'function' ? useComposers : () => EMPTY_COMPOSERS;

function HostCard({ children }: { children: ReactNode }) {
  if (typeof SettingsCard === 'function') return <SettingsCard>{children}</SettingsCard>;
  return <View style={{ gap: 10 }}>{children}</View>;
}

class Boundary extends Component<{ children: ReactNode; color: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <Text style={{ color: this.props.color, padding: 16 }}>
        SubscriptionEvo could not display this view. Close and reopen it. / 请关闭后重新打开。
      </Text>
    ) : (
      this.props.children
    );
  }
}

export function Button({
  theme,
  compact,
  busy,
  title,
  action,
  selected = false,
  disabled = false,
  primary = false,
  quiet = false,
  dense = false,
  fullWidth = false,
  displayTitle,
}: {
  theme: PluginAgentPanelProps['theme'];
  compact: boolean;
  busy: boolean;
  title: string;
  action: () => void;
  selected?: boolean;
  disabled?: boolean;
  primary?: boolean;
  quiet?: boolean;
  dense?: boolean;
  fullWidth?: boolean;
  displayTitle?: string;
}) {
  const [hovered, setHovered] = useState(false);
  const fg = theme.colors.foreground;
  const label = { color: fg, fontSize: 14, lineHeight: 20 };
  const inactiveBg = primary
    ? theme.colors.accent
    : quiet
      ? hovered
        ? theme.colors.surface2
        : 'transparent'
      : selected
        ? theme.colors.surface2
        : hovered
          ? theme.colors.surface2
          : theme.colors.surface1;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: disabled || busy, selected }}
      disabled={disabled || busy}
      onPress={action}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        paddingHorizontal: dense ? (compact ? 10 : 9) : 14,
        paddingVertical: dense ? (compact ? 6 : 4) : compact ? 10 : 7,
        borderRadius: 6,
        backgroundColor: pressed
          ? primary
            ? theme.colors.accent
            : theme.colors.surface2
          : inactiveBg,
        minHeight: dense ? (compact ? 34 : 28) : compact ? 44 : 36,
        justifyContent: 'center',
        ...(fullWidth
          ? { width: '100%' as const, alignSelf: 'stretch' as const }
          : primary
            ? { minWidth: 112 }
            : {}),
        ...(dense
          ? {
              borderWidth: 1,
              borderColor: selected ? theme.colors.accent : theme.colors.border,
            }
          : !primary && !quiet
            ? {
                borderWidth: 1,
                borderColor: selected ? theme.colors.accent : theme.colors.border,
              }
            : {}),
        opacity: disabled || busy ? 0.5 : pressed ? 0.88 : 1,
      })}
    >
      <Text
        style={{
          ...label,
          color: primary ? theme.colors.accentForeground : fg,
          fontWeight: primary || selected ? '500' : '400',
          textAlign: 'center',
          ...(dense ? { fontSize: 12, lineHeight: 16 } : {}),
        }}
      >
        {displayTitle ?? title}
      </Text>
    </Pressable>
  );
}

export function QueuePanel(props: PluginAgentPanelProps) {
  return (
    <Boundary
      key={`${props.host.id}:${props.params.agentId}`}
      color={props.theme.colors.foreground}
    >
      <Panel {...props} agentId={props.params.agentId} />
    </Boundary>
  );
}
export function GoalPanel(props: PluginAgentPanelProps) {
  return (
    <Boundary
      key={`${props.host.id}:${props.params.agentId}`}
      color={props.theme.colors.foreground}
    >
      <Panel {...props} agentId={props.params.agentId} initialSection="goal" fixedSection="goal" />
    </Boundary>
  );
}
export function AutomationEditor(props: PluginSurfaceProps & { agentId: string }) {
  return (
    <Boundary key={`${props.host.id}:${props.agentId}`} color={props.theme.colors.foreground}>
      <Panel {...props} surface="embedded" initialSection="rules" fixedSection="rules" />
    </Boundary>
  );
}
type PanelSurface = 'panel' | 'popover' | 'embedded';
type PanelProps = Pick<PluginAgentPanelProps, 'theme' | 'layout' | 'host'> & {
  agentId: string;
  surface?: PanelSurface;
  initialSection?: Section;
  fixedSection?: 'rules' | 'goal';
};
function Popover(props: PluginButtonContentProps & { initialSection: Section }) {
  if (props.context !== 'agent') return null;
  return (
    <Boundary key={`${props.host.id}:${props.agentId}`} color={props.theme.colors.foreground}>
      <Panel {...props} agentId={props.agentId} surface="popover" />
    </Boundary>
  );
}
export function SchedulePopover(props: PluginButtonContentProps) {
  return <Popover {...props} initialSection="compose" />;
}
export function QueuePopover(props: PluginButtonContentProps) {
  return <Popover {...props} initialSection="queue" />;
}

function parseAtPreview(value: string) {
  try {
    return { at: parseLocalTime(value), error: null as string | null };
  } catch (e) {
    return { at: null, error: e instanceof Error ? e.message : 'Invalid time' };
  }
}

function Panel({
  theme,
  layout,
  host,
  agentId,
  surface = 'panel',
  initialSection = 'queue',
  fixedSection,
}: PanelProps) {
  const c = useCopy();
  const { locale } = useTranslation(messages);
  const toast = useSafeToast();
  const queryClient = useQueryClient();
  const colors = statusColors(theme);
  const provider = useAgent(agentId, (a) => a.provider);
  const [composer] = useSafeComposers({ agentId });
  const paseo = usePaseo();
  const draftKey = `${paseo.agents.ref(agentId).address.serverId}:${agentId}`;
  const settings = useSettings(api.connection);
  const read = useRpc(api.view),
    add = useRpc(api.submit),
    edit = useRpc(api.edit),
    revise = useRpc(api.revise),
    save = useRpc(api.policy),
    changeGoal = useRpc(api.goal),
    inspect = useRpc(api.inspectConnection);
  const query = useQuery({
    queryKey: ['evo-queue', host.id, agentId],
    queryFn: () => read({ agentId }),
    refetchInterval: 3000,
    retry: false,
  });
  const [savedEdit] = useState(() => (fixedSection ? undefined : editingDrafts.get(draftKey)));
  const [section, setSection] = useState<Section>(initialSection);
  const composerPrompt = section === 'compose' ? composer?.prompt?.trim() : '';
  const [savedDraft] = useState(() => savedEdit?.draft ?? editorDrafts.get(draftKey));
  const [home, setHome] = useState('~/.paseo');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [text, setText] = useState(savedDraft?.text ?? '');
  const [mode, setMode] = useState<Trigger['kind']>(savedDraft?.mode ?? 'at');
  const [at, setAt] = useState(savedDraft?.at ?? localTime(Date.now() + 30 * 60_000));
  const [preset, setPreset] = useState<string | null>(savedDraft ? null : '30');
  const [min, setMin] = useState(savedDraft?.min ?? '2'),
    [max, setMax] = useState(savedDraft?.max ?? '5');
  const [editing, setEditing] = useState<Job | null>(savedEdit?.job ?? null);
  const [rules, setRules] = useState<Policy | null>(null);
  const [rulesRevision, setRulesRevision] = useState(0);
  const [rulesReload, setRulesReload] = useState(0);
  const [objective, setObjective] = useState(''),
    [turns, setTurns] = useState('10'),
    [hours, setHours] = useState('24');
  const [nativeOff, setNativeOff] = useState(false);
  const focused = useSyncExternalStore(
    subscribeFocus,
    () => getFocus(draftKey),
    () => getFocus(draftKey),
  );
  useEffect(() => {
    if (focused && surface === 'panel') {
      if (!fixedSection) setSection(focused.section);
      if (focused.objective) setObjective(focused.objective);
    }
  }, [focused, surface, fixedSection]);
  const pendingRequest = useRef<{ payload: string; id: string } | null>(
    savedDraft?.request ?? null,
  );
  useEffect(() => {
    if (section === 'compose') {
      try {
        retainEditor();
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Unable to retain draft');
      }
    }
  }, [draftKey, text, mode, at, min, max, editing, section]);
  const hostStatus = useHostStatus(host.id);
  useOnHostOnline(host.id, () => {
    void query.refetch();
    void queryClient.invalidateQueries({ queryKey: ['evo-queue-counts', host.id] });
    queueChanged();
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
  const state = query.data?.state;
  const rawPolicy = state?.policies[agentId];
  const policy = rawPolicy
    ? {
        ...freshPolicy(),
        ...rawPolicy,
        delay: { ...freshPolicy().delay, ...rawPolicy.delay },
      }
    : freshPolicy();
  const currentRules = rules ?? policy;
  const jobs = state?.jobs ?? [];
  function loadDraft(draft?: EditorDraft) {
    setText(draft?.text ?? '');
    setMode(draft?.mode ?? 'at');
    setAt(draft?.at ?? localTime(Date.now() + 30 * 60_000));
    setMin(draft?.min ?? '2');
    setMax(draft?.max ?? '5');
    setPreset(null);
    pendingRequest.current = draft?.request ?? null;
  }
  function retainEditor() {
    const draft: EditorDraft = {
      text,
      mode,
      at,
      min,
      max,
      request: pendingRequest.current,
    };
    if (editing) keepEditingDraft(draftKey, editing, draft);
    else keepEditorDraft(draftKey, draft);
  }
  function finishEditor() {
    if (editing) {
      editingDrafts.delete(draftKey);
      setEditing(null);
      loadDraft(editorDrafts.get(draftKey));
    } else {
      editorDrafts.delete(draftKey);
      loadDraft();
    }
    setError('');
    setSection('queue');
  }
  useEffect(() => {
    const request = pendingRequest.current;
    if (
      !fixedSection &&
      !busy &&
      request &&
      jobs.some((j) =>
        editing ? j.id === editing.id && j.lastEdit?.id === request.id : j.requestId === request.id,
      )
    )
      finishEditor();
  }, [state, busy, fixedSection, draftKey]);
  const pending = jobs.filter((j) => ['queued', 'dispatching', 'unknown'].includes(j.status));
  const editChanged = Boolean(
    editing && jobs.find((j) => j.id === editing.id)?.revision !== editing.revision,
  );
  const g = policy.goal;
  const fg = theme.colors.foreground,
    muted = theme.colors.foregroundMuted;
  const row = {
    flexDirection: 'row' as const,
    flexWrap: 'wrap' as const,
    gap: 8,
    alignItems: 'center' as const,
  };
  const label = { color: fg, fontSize: 14, lineHeight: 20 };
  const hint = { color: muted, fontSize: 12, lineHeight: 18 };
  const input = {
    color: fg,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: layout.compact ? 10 : 8,
    fontSize: 14,
    minHeight: layout.compact ? 42 : 40,
    minWidth: 0,
  };
  const reason = (key: string) => (reasons[key] ? c(...reasons[key]) : key);
  async function run(fn: () => Promise<unknown>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
      await query.refetch();
      void queryClient.invalidateQueries({ queryKey: ['evo-queue-counts', host.id] });
      queueChanged();
    } catch (e) {
      setError(
        e && typeof e === 'object' && 'issues' in e
          ? c(
              '输入格式或范围不正确，请检查后重试',
              'Check the input format and range, then try again',
            )
          : e instanceof Error
            ? e.message
            : c('操作失败，内容已保留', 'Action failed; input was retained'),
      );
      // A failed acknowledgement may still have changed the durable queue.
      await query.refetch();
      void queryClient.invalidateQueries({ queryKey: ['evo-queue-counts', host.id] });
      queueChanged();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  const buttonProps = { theme, compact: layout.compact, busy };
  function trigger(): Trigger {
    if (mode === 'idle') return { kind: 'idle' };
    if (mode === 'at') {
      // Preserve seconds from a slash-scheduled message when only its text changes.
      if (editing?.trigger.kind === 'at' && at === localTime(editing.trigger.at))
        return editing.trigger;
      return { kind: 'at', at: parseLocalTime(at) };
    }
    const minNum = Number(min.trim() || NaN);
    const maxNum = Number(max.trim() || NaN);
    if (
      !Number.isInteger(minNum) ||
      !Number.isInteger(maxNum) ||
      minNum < 0 ||
      maxNum > 1440 ||
      maxNum < minNum
    ) {
      throw new Error(
        c(
          '请输入 0–1440 的整数分钟范围，且最多不小于最少',
          'Enter whole minutes between 0 and 1440, with max at least min',
        ),
      );
    }
    return TriggerSchema.parse({
      kind: 'quota',
      delay: { min: minNum, max: maxNum },
    });
  }
  function rule<K extends keyof Policy>(key: K, value: Policy[K]) {
    if (!rules) setRulesRevision(state?.revision ?? 0);
    setRules({ ...currentRules, [key]: value });
  }
  function submit() {
    return run(async () => {
      const value = { text: text.trim(), trigger: trigger() };
      api.submit.input.parse({ agentId, requestId: 'validate', ...value });
      if (
        !pendingRequest.current &&
        (!editing || JSON.stringify(value.trigger) !== JSON.stringify(editing.trigger)) &&
        value.trigger.kind === 'at' &&
        (value.trigger.at <= Date.now() || value.trigger.at > Date.now() + 365 * 86_400_000)
      )
        throw new Error(c('请选择一年内的未来时间', 'Choose a future time within one year'));
      {
        const payload = JSON.stringify(value);
        if (pendingRequest.current && pendingRequest.current.payload !== payload)
          throw new Error(
            c(
              '上次入队尚未确认，请重试原来的操作',
              'The previous submission is unconfirmed. Retry the same action.',
            ),
          );
        if (!pendingRequest.current) pendingRequest.current = { payload, id: requestId() };
        retainEditor();
        const common = {
          agentId,
          requestId: pendingRequest.current.id,
          allowDelivery: true,
          ...value,
        };
        const result = editing
          ? await revise({
              ...common,
              id: editing.id,
              revision: editing.revision,
              action: 'edit',
            })
          : await add(common);
        if ('rejected' in result) {
          pendingRequest.current = null;
          retainEditor();
          throw new Error(result.rejected);
        }
      }
      const wasEditing = Boolean(editing);
      finishEditor();
      toast.show(wasEditing ? c('已保存修改', 'Changes saved') : c('已安排发送', 'Scheduled'), {
        variant: 'success',
      });
    });
  }
  function beginEdit(j: Job, preserveInput = false) {
    if (pendingRequest.current) {
      setError(c('请先确认上次操作的结果', 'Resolve the previous operation first'));
      return;
    }
    setError('');
    const draft: EditorDraft = preserveInput
      ? { text, mode, at, min, max, request: null }
      : {
          text: j.text,
          mode: j.trigger.kind,
          at:
            j.trigger.kind === 'at' ? localTime(j.trigger.at) : localTime(Date.now() + 30 * 60_000),
          min: j.trigger.kind === 'quota' ? String(j.trigger.delay.min) : '2',
          max: j.trigger.kind === 'quota' ? String(j.trigger.delay.max) : '5',
          request: null,
        };
    keepEditingDraft(draftKey, j, draft);
    setEditing(j);
    loadDraft(draft);
    setSection('compose');
  }
  const action = (j: Job, name: 'cancel' | 'withdraw' | 'up') =>
    run(async () => {
      await edit({ agentId, id: j.id, revision: j.revision, action: name });
      if (name === 'withdraw')
        toast.show(c('已撤回消息', 'Message withdrawn'), { variant: 'info' });
    });
  const goalAction = (actionName: 'pause' | 'resume' | 'clear') =>
    run(async () => {
      await changeGoal({ agentId, revision: state!.revision, action: actionName });
      toast.show(
        actionName === 'pause'
          ? c('已暂停目标', 'Goal paused')
          : actionName === 'resume'
            ? c('已恢复目标', 'Goal resumed')
            : c('已清除目标', 'Goal cleared'),
        { variant: 'info' },
      );
    });

  const atParts = at.split(' ');
  const atDate = atParts[0] ?? '';
  const atTime = atParts[1] ?? '';
  const atPreview = mode === 'at' ? parseAtPreview(at) : { at: null, error: null };
  const relativePreview =
    atPreview.at !== null
      ? relativeMinutes(atPreview.at, Date.now(), locale.startsWith('zh'))
      : null;

  const delayRules = currentRules.delay ?? freshPolicy().delay;
  const continueTextValue = currentRules.continueText ?? '';
  const retriesError =
    !Number.isInteger(currentRules.maxRetries) ||
    currentRules.maxRetries < 1 ||
    currentRules.maxRetries > 10
      ? c('请输入 1–10 的整数', 'Enter a whole number from 1 to 10')
      : null;
  const minDelayError =
    !Number.isInteger(delayRules.min) || delayRules.min < 0 || delayRules.min > 1440
      ? c('请输入 0–1440 的整数', 'Enter a whole number from 0 to 1440')
      : null;
  const maxDelayError =
    !Number.isInteger(delayRules.max) ||
    delayRules.max < 0 ||
    delayRules.max > 1440 ||
    delayRules.max < delayRules.min
      ? c('请输入不小于最小等待的 0–1440 整数', 'Enter a whole number >= min and <= 1440')
      : null;
  const rulesInvalid = Boolean(
    retriesError || minDelayError || maxDelayError || !continueTextValue.trim(),
  );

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
  const actionError = error || (serverStatus === 'connected' ? serverErrorText : '');
  const showSetupForm =
    !query.isPending &&
    !hostOffline &&
    !query.isError &&
    (isUnconfigured ||
      (serverStatus === 'error' &&
        ['wrong-daemon', 'unsafe-home', 'settings-invalid'].includes(query.data?.errorCode ?? '')));
  const showStatusNotice =
    !query.isPending && (isConnecting || isReconnecting)
      ? isConnecting && !hostOffline && !query.isError
        ? c('正在连接主机…', 'Connecting to host…')
        : c('主机连接已断开，正在重连…', 'Host disconnected, reconnecting…')
      : '';
  const showContinuationStatus =
    section === 'rules' || section === 'goal' || policy.automatic || Boolean(policy.goal);

  const header =
    !fixedSection && (section === 'queue' || section === 'compose') ? (
      <QueueHeader
        theme={theme}
        compact={layout.compact}
        section={section}
        count={pending.length}
        editing={Boolean(editing)}
        busy={busy}
        onNavigate={() => setSection(section === 'queue' ? 'compose' : 'queue')}
      />
    ) : null;

  const content = (
    <>
      {query.isPending && !query.data ? (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Icon name="RefreshCw" size={13} color={muted} />
          <Text style={hint}>{c('正在连接主机…', 'Connecting to host…')}</Text>
        </View>
      ) : null}
      {showStatusNotice ? (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Icon name="RefreshCw" size={13} color={colors.warning} />
          <Text style={{ ...hint, flex: 1, color: fg }}>{showStatusNotice}</Text>
        </View>
      ) : null}
      {fatalError || actionError ? (
        <View
          style={{
            gap: 8,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.danger,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text selectable style={{ ...hint, color: colors.danger }}>
            {actionError || fatalError}
          </Text>
        </View>
      ) : null}
      {showSetupForm ? (
        <SettingsSection title={c('连接当前主机', 'Connect this host')}>
          <HostCard>
            <View style={{ padding: 12, gap: 10 }}>
              <TextInput
                accessibilityLabel="Paseo home"
                value={home}
                onChangeText={setHome}
                placeholder="~/.paseo"
                placeholderTextColor={muted}
                style={input}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Button
                {...buttonProps}
                primary
                fullWidth={layout.compact}
                title={c('连接', 'Connect')}
                disabled={settings.status !== 'ready'}
                action={() => {
                  void run(async () => {
                    if (settings.status !== 'ready') return;
                    const binding = await inspect({ home, agentId });
                    if (!(await settings.save(binding, settings.revision)))
                      throw new Error(c('连接设置保存失败', 'Connection settings were not saved'));
                    toast.show(c('已连接到当前主机', 'Connected to host'), { variant: 'success' });
                  });
                }}
              />
            </View>
          </HostCard>
        </SettingsSection>
      ) : query.data?.connected ? (
        <>
          {showContinuationStatus && policy.notice ? (
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                paddingHorizontal: 10,
                paddingVertical: 7,
                borderRadius: 6,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Icon name="Info" size={13} color={colors.warning} />
              <Text style={{ ...hint, flex: 1, color: fg }}>{reason(policy.notice)}</Text>
            </View>
          ) : null}
          {showContinuationStatus && policy.paused ? (
            <View
              style={{
                ...row,
                justifyContent: 'space-between',
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 6,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ ...hint, color: colors.warning, flex: 1, minWidth: 140 }}>
                {c('本会话自动续跑已暂停', 'Continuation paused for this session')}
              </Text>
              <QueueAction
                theme={theme}
                compact={layout.compact}
                disabled={busy}
                icon="Play"
                title={c('检查后恢复', 'Resume after review')}
                label={c('检查后恢复', 'Resume after review')}
                onPress={() => {
                  void run(async () => {
                    await save({
                      agentId,
                      revision: state!.revision,
                      values: { ...policy, paused: false },
                    });
                    toast.show(c('已恢复本会话自动续跑', 'Continuation resumed'), {
                      variant: 'success',
                    });
                  });
                }}
              />
            </View>
          ) : null}
          {section === 'compose' ? (
            <View style={{ gap: 10 }}>
              {editing ? (
                <View style={{ ...row, justifyContent: 'flex-end' }}>
                  <QueueAction
                    theme={theme}
                    compact={layout.compact}
                    title={c('放弃编辑', 'Discard edit')}
                    label={c('放弃编辑', 'Discard edit')}
                    disabled={busy || Boolean(pendingRequest.current)}
                    onPress={finishEditor}
                  />
                </View>
              ) : null}
              {editing && editChanged && !pendingRequest.current ? (
                <View style={{ gap: 8 }}>
                  <Text style={hint}>
                    {c(
                      '这条消息的状态已变化，请检查队列后更新编辑版本。输入内容会保留。',
                      'This message changed. Review the queue before updating your edit version. Your text is retained.',
                    )}
                  </Text>
                  <Button
                    {...buttonProps}
                    title={c('更新编辑版本', 'Update edit version')}
                    action={() => {
                      const current = jobs.find((j) => j.id === editing.id);
                      if (current?.status === 'queued') beginEdit(current, true);
                      else
                        setError(
                          c(
                            '消息已不在待发送队列中，请保留输入并放弃本次编辑',
                            'The message is no longer queued. Keep your text and discard this edit.',
                          ),
                        );
                    }}
                  />
                </View>
              ) : null}
              <TextInput
                accessibilityLabel={c('消息内容', 'Message')}
                value={text}
                onChangeText={setText}
                editable={!busy && !pendingRequest.current}
                multiline
                maxLength={16000}
                placeholder={c('输入要发送的消息', 'Message to send')}
                placeholderTextColor={muted}
                style={{ ...input, minHeight: 84, maxHeight: 168, textAlignVertical: 'top' }}
              />
              {!editing && !text.trim() && !pendingRequest.current && composerPrompt ? (
                <QueueAction
                  theme={theme}
                  compact={layout.compact}
                  icon="CornerDownLeft"
                  title={c('填入当前输入框内容', 'Use composer text')}
                  label={c('填入当前输入框内容', 'Use composer text')}
                  disabled={busy}
                  onPress={() => setText(composerPrompt)}
                />
              ) : null}
              <SendMode
                theme={theme}
                compact={layout.compact}
                value={mode}
                onChange={setMode}
                disabled={busy || Boolean(pendingRequest.current)}
              />
              {mode === 'at' ? (
                <View style={{ gap: 8 }}>
                  <View style={{ ...row, gap: 6 }}>
                    {[10, 30, 60, 120].map((minutes) => (
                      <Button
                        {...buttonProps}
                        key={minutes}
                        dense
                        selected={preset === String(minutes)}
                        title={c(`${minutes} 分钟后`, `In ${minutes} min`)}
                        displayTitle={
                          minutes === 60
                            ? c('1 小时后', 'In 1 hour')
                            : minutes === 120
                              ? c('2 小时后', 'In 2 hours')
                              : undefined
                        }
                        disabled={Boolean(pendingRequest.current)}
                        action={() => {
                          setAt(localTime(Date.now() + minutes * 60_000));
                          setPreset(String(minutes));
                        }}
                      />
                    ))}
                    <Button
                      {...buttonProps}
                      dense
                      selected={preset === 'tomorrow-9'}
                      title={c('明早 9:00', 'Tomorrow 9:00')}
                      disabled={Boolean(pendingRequest.current)}
                      action={() => {
                        const target = new Date();
                        target.setDate(target.getDate() + 1);
                        target.setHours(9, 0, 0, 0);
                        setAt(localTime(target.getTime()));
                        setPreset('tomorrow-9');
                      }}
                    />
                  </View>
                  <View style={{ ...row, alignItems: 'flex-end' }}>
                    <View style={{ flex: 1.35, minWidth: 132, gap: 4 }}>
                      <Text numberOfLines={1} style={hint}>
                        {c('日期', 'Date')}
                      </Text>
                      <TextInput
                        accessibilityLabel={c('日期', 'Date')}
                        value={atDate}
                        onChangeText={(date) => {
                          setAt(`${date} ${atTime}`);
                          setPreset(null);
                        }}
                        editable={!busy && !pendingRequest.current}
                        placeholder="YYYY-MM-DD"
                        placeholderTextColor={muted}
                        style={input}
                        autoCapitalize="none"
                      />
                    </View>
                    <View style={{ flex: 1, minWidth: 100, gap: 4 }}>
                      <Text numberOfLines={1} style={hint}>
                        {c('时间（本地）', 'Time (local)')}
                      </Text>
                      <TextInput
                        accessibilityLabel={c('时间', 'Time')}
                        value={atTime}
                        onChangeText={(time) => {
                          setAt(`${atDate} ${time}`);
                          setPreset(null);
                        }}
                        editable={!busy && !pendingRequest.current}
                        placeholder="HH:mm"
                        placeholderTextColor={muted}
                        style={input}
                        autoCapitalize="none"
                      />
                    </View>
                  </View>
                  {atPreview.error ||
                  (atPreview.at !== null && atPreview.at <= Date.now()) ||
                  relativePreview ? (
                    <Text
                      style={{
                        ...hint,
                        color:
                          atPreview.error || (atPreview.at !== null && atPreview.at <= Date.now())
                            ? colors.danger
                            : muted,
                      }}
                    >
                      {atPreview.error
                        ? c('使用 YYYY-MM-DD HH:mm 格式', 'Use YYYY-MM-DD HH:mm')
                        : atPreview.at !== null && atPreview.at <= Date.now()
                          ? c('请选择未来时间', 'Choose a future time')
                          : relativePreview}
                    </Text>
                  ) : null}
                </View>
              ) : null}
              {mode === 'quota' ? (
                <View style={{ gap: 8 }}>
                  <View style={{ ...row, gap: 6 }}>
                    {(
                      [
                        [0, 0, c('立即（0 分钟）', '0 min')],
                        [2, 5, c('2–5 分钟', '2–5 min')],
                        [5, 10, c('5–10 分钟', '5–10 min')],
                      ] as const
                    ).map(([lo, hi, labelText]) => (
                      <Button
                        {...buttonProps}
                        key={`${lo}-${hi}`}
                        dense
                        selected={min === String(lo) && max === String(hi)}
                        title={labelText}
                        disabled={Boolean(pendingRequest.current)}
                        action={() => {
                          setMin(String(lo));
                          setMax(String(hi));
                        }}
                      />
                    ))}
                  </View>
                  <View style={{ ...row, alignItems: 'flex-end' }}>
                    <View style={{ flex: 1, minWidth: 120, gap: 4 }}>
                      <Text numberOfLines={1} style={hint}>
                        {c('至少等待（分钟）', 'At least (min)')}
                      </Text>
                      <TextInput
                        accessibilityLabel={c('最少分钟', 'Minimum minutes')}
                        value={min}
                        onChangeText={setMin}
                        editable={!busy && !pendingRequest.current}
                        keyboardType="numeric"
                        style={input}
                      />
                    </View>

                    <View style={{ flex: 1, minWidth: 120, gap: 4 }}>
                      <Text numberOfLines={1} style={hint}>
                        {c('最多等待（分钟）', 'At most (min)')}
                      </Text>
                      <TextInput
                        accessibilityLabel={c('最多分钟', 'Maximum minutes')}
                        value={max}
                        onChangeText={setMax}
                        editable={!busy && !pendingRequest.current}
                        keyboardType="numeric"
                        style={input}
                      />
                    </View>
                  </View>
                </View>
              ) : null}
              <View
                style={{
                  ...row,
                  justifyContent: 'flex-end',
                  paddingTop: 10,
                  borderTopWidth: 1,
                  borderTopColor: theme.colors.border,
                }}
              >
                <Button
                  {...buttonProps}
                  primary
                  fullWidth={layout.compact}
                  displayTitle={editing ? c('保存修改', 'Save changes') : c('安排发送', 'Schedule')}
                  title={
                    editing ? c('保存修改', 'Save changes') : c('安排发送', 'Schedule message')
                  }
                  disabled={!text.trim() || (editChanged && !pendingRequest.current)}
                  action={() => {
                    void submit();
                  }}
                />
              </View>
              {pendingRequest.current && !error ? (
                <Text style={hint}>
                  {c(
                    '保存结果尚未确认，请重试原操作',
                    'Save is unconfirmed. Retry the same action.',
                  )}
                </Text>
              ) : null}
            </View>
          ) : null}
          {section === 'queue' ? (
            <>
              {drafts.has(draftKey) ? (
                <View
                  style={{
                    gap: 8,
                    padding: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.warning,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={hint}>
                    {c(
                      '上次命令未成功入队，原文保留如下',
                      'The command was not confirmed. Its text is retained below.',
                    )}
                  </Text>
                  <Text selectable style={label}>
                    {drafts.get(draftKey)}
                  </Text>
                  <View style={row}>
                    <Button
                      {...buttonProps}
                      title={c('复制原文', 'Copy text')}
                      action={() => {
                        void run(async () => {
                          await copyText(drafts.get(draftKey)!);
                          toast.show(c('已复制', 'Copied'), { variant: 'success' });
                        });
                      }}
                    />
                    <Button
                      {...buttonProps}
                      title={c('已处理', 'Dismiss')}
                      action={() => {
                        drafts.delete(draftKey);
                        void query.refetch();
                      }}
                    />
                  </View>
                </View>
              ) : null}
              <QueueList
                theme={theme}
                compact={layout.compact}
                busy={busy}
                jobs={jobs}
                now={query.data?.now ?? Date.now()}
                editingId={editing?.id}
                editDisabled={Boolean(pendingRequest.current)}
                goalObjective={g?.objective}
                onEdit={(j) => {
                  if (editing?.id === j.id) setSection('compose');
                  else beginEdit(j);
                }}
                onAction={(j, name) => {
                  void action(j, name);
                }}
                onCopy={(value) => {
                  void run(async () => {
                    await copyText(value);
                    toast.show(c('已复制到剪贴板', 'Copied'), { variant: 'success' });
                  });
                }}
              />
            </>
          ) : null}
          {section === 'rules' ? (
            <View style={{ gap: 16 }}>
              <SettingsSection
                key={`${rulesReload}:${rules ? rulesRevision : state?.revision}`}
                title={c('自动续跑', 'Automatic continuation')}
              >
                <HostCard>
                  <SettingsSwitch
                    label={c('自动发送', 'Automatic delivery')}
                    value={currentRules.automatic}
                    onValueChange={(v) => rule('automatic', v)}
                  />
                  {provider === 'codex' ? (
                    <SettingsSwitch
                      label={c('已关闭本会话的原生 /goal', 'Native /goal is off in this session')}
                      value={currentRules.nativeGoalOff}
                      onValueChange={(v) => rule('nativeGoalOff', v)}
                    />
                  ) : null}
                  <SettingsSwitch
                    label={c('临时错误后重试', 'Retry temporary errors')}
                    value={currentRules.retry}
                    onValueChange={(v) => rule('retry', v)}
                  />
                  <SettingsSwitch
                    label={c('额度恢复后继续', 'Continue after quota recovery')}
                    value={currentRules.quotaResume}
                    onValueChange={(v) => rule('quotaResume', v)}
                  />
                  <SettingsInput
                    label={c('继续文案', 'Continuation message')}
                    initialValue={continueTextValue}
                    error={
                      !continueTextValue.trim()
                        ? c('请输入继续文案', 'Enter a continuation message')
                        : null
                    }
                    onChangeText={(v) => rule('continueText', v)}
                  />
                  <SettingsInput
                    label={c('最多连续恢复次数', 'Maximum consecutive recovery attempts')}
                    initialValue={String(currentRules.maxRetries)}
                    error={retriesError}
                    onChangeText={(v) => rule('maxRetries', Number(v))}
                  />
                  <SettingsInput
                    label={c('恢复后至少等待（分钟）', 'Minimum recovery delay (minutes)')}
                    initialValue={String(delayRules.min)}
                    error={minDelayError}
                    onChangeText={(v) =>
                      rule('delay', { ...delayRules, min: Number(v.trim() || NaN) })
                    }
                  />
                  <SettingsInput
                    label={c('恢复后最多等待（分钟）', 'Maximum recovery delay (minutes)')}
                    initialValue={String(delayRules.max)}
                    error={maxDelayError}
                    onChangeText={(v) =>
                      rule('delay', { ...delayRules, max: Number(v.trim() || NaN) })
                    }
                  />
                </HostCard>
                <View style={{ ...row, justifyContent: 'flex-end' }}>
                  {rules ? (
                    <Button
                      {...buttonProps}
                      quiet
                      title={c('重新载入设置', 'Reload settings')}
                      action={() => {
                        void run(async () => {
                          await query.refetch();
                          setRules(null);
                          setRulesReload((n) => n + 1);
                        });
                      }}
                    />
                  ) : null}
                  <Button
                    {...buttonProps}
                    primary
                    fullWidth={layout.compact && !rules}
                    title={c('保存设置', 'Save settings')}
                    disabled={!rules || rulesInvalid}
                    action={() => {
                      void run(async () => {
                        const values = Policy.parse(currentRules);
                        await save({ agentId, revision: rulesRevision, values });
                        setRules(null);
                        toast.show(c('续跑设置已保存', 'Continuation settings saved'), {
                          variant: 'success',
                        });
                      });
                    }}
                  />
                </View>
              </SettingsSection>
            </View>
          ) : null}
          {section === 'goal' ? (
            <SettingsSection title={c('目标', 'Goal')}>
              <HostCard>
                {g ? (
                  <View style={{ padding: 12, gap: 10 }}>
                    <Text style={{ ...label, fontWeight: '500' }}>{g.objective}</Text>
                    <View style={{ gap: 5 }}>
                      <View style={{ ...row, justifyContent: 'space-between' }}>
                        <Text
                          style={{
                            ...hint,
                            color:
                              g.status === 'completed'
                                ? colors.success
                                : g.status === 'blocked' || g.status === 'budget'
                                  ? colors.danger
                                  : g.status === 'active'
                                    ? theme.colors.accent
                                    : colors.warning,
                            fontWeight: '500',
                          }}
                        >
                          {
                            {
                              active: c('进行中', 'Active'),
                              paused: c('已暂停', 'Paused'),
                              blocked: c('需要处理', 'Needs attention'),
                              completed: c('模型报告已完成', 'Model reported completion'),
                              budget: c('已达到预算或期限', 'Budget or deadline reached'),
                            }[g.status]
                          }
                        </Text>
                        <Text style={hint}>
                          {c(`第 ${g.turns} / ${g.maxTurns} 轮`, `Turn ${g.turns} / ${g.maxTurns}`)}
                        </Text>
                      </View>
                      <View
                        style={{
                          height: 4,
                          borderRadius: 2,
                          backgroundColor: theme.colors.surface2,
                          overflow: 'hidden',
                        }}
                      >
                        <View
                          style={{
                            height: 4,
                            borderRadius: 2,
                            width: `${Math.min(100, Math.round((g.turns / Math.max(1, g.maxTurns)) * 100))}%`,
                            backgroundColor:
                              g.status === 'completed'
                                ? colors.success
                                : g.status === 'blocked' || g.status === 'budget'
                                  ? colors.danger
                                  : theme.colors.accent,
                          }}
                        />
                      </View>
                    </View>
                    {g.progress ? (
                      <Text selectable style={label}>
                        {g.progress}
                      </Text>
                    ) : null}
                    {g.evidence.map((e, i) => (
                      <Text key={i} selectable style={hint}>
                        • {e}
                      </Text>
                    ))}
                    <View style={row}>
                      {g.status === 'active' ? (
                        <Button
                          {...buttonProps}
                          title={c('暂停目标', 'Pause goal')}
                          action={() => {
                            void goalAction('pause');
                          }}
                        />
                      ) : !['completed', 'budget'].includes(g.status) ? (
                        <Button
                          {...buttonProps}
                          primary
                          title={c('恢复目标', 'Resume goal')}
                          action={() => {
                            void goalAction('resume');
                          }}
                        />
                      ) : null}
                      <Button
                        {...buttonProps}
                        quiet
                        title={c('清除目标', 'Clear goal')}
                        action={() => {
                          void goalAction('clear');
                        }}
                      />
                    </View>
                  </View>
                ) : (
                  <>
                    <View style={{ padding: layout.compact ? 12 : 14 }}>
                      <TextInput
                        accessibilityLabel={c('目标描述', 'Objective')}
                        value={objective}
                        onChangeText={setObjective}
                        maxLength={8000}
                        multiline
                        placeholder={c(
                          '描述目标与完成条件',
                          'Describe the objective and completion criteria',
                        )}
                        placeholderTextColor={muted}
                        style={{ ...input, minHeight: 88, textAlignVertical: 'top' }}
                      />
                    </View>
                    <SettingsInput
                      label={c('最多回合', 'Maximum turns')}
                      initialValue={turns}
                      onChangeText={setTurns}
                    />
                    <SettingsInput
                      label={c('有效小时数', 'Expires after hours')}
                      initialValue={hours}
                      onChangeText={setHours}
                    />
                    {provider === 'codex' ? (
                      <SettingsSwitch
                        label={c('已关闭本会话的原生 /goal', 'Native /goal is off in this session')}
                        value={nativeOff}
                        onValueChange={setNativeOff}
                      />
                    ) : null}
                  </>
                )}
              </HostCard>
              {!g ? (
                <View style={{ ...row, justifyContent: 'flex-end' }}>
                  <Button
                    {...buttonProps}
                    primary
                    fullWidth={layout.compact}
                    title={c('建立目标', 'Create goal')}
                    disabled={!objective.trim() || (provider === 'codex' && !nativeOff)}
                    action={() => {
                      void run(async () => {
                        await changeGoal({
                          agentId,
                          revision: state!.revision,
                          action: 'create',
                          objective,
                          maxTurns: Number(turns),
                          hours: Number(hours),
                          nativeGoalOff: nativeOff,
                        });
                        setObjective('');
                        toast.show(c('已建立目标', 'Goal created'), { variant: 'success' });
                      });
                    }}
                  />
                </View>
              ) : null}
            </SettingsSection>
          ) : null}
        </>
      ) : null}
    </>
  );
  if (surface === 'embedded') {
    return (
      <View style={{ gap: 12, width: '100%' }}>
        {header}
        {content}
      </View>
    );
  }
  if (surface === 'popover') {
    const pad = layout.compact ? 16 : 12;
    return (
      <View style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, width: '100%' }}>
        {header ? (
          <View
            style={{
              paddingHorizontal: pad,
              paddingTop: 10,
              paddingBottom: layout.compact ? 10 : 8,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
            }}
          >
            {header}
          </View>
        ) : null}
        <ScrollView
          style={{ flexGrow: 1, flexShrink: 1, minHeight: 0 }}
          contentContainerStyle={{
            paddingHorizontal: pad,
            paddingTop: 12,
            paddingBottom: layout.compact ? 20 : 14,
            gap: 12,
          }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          {content}
        </ScrollView>
      </View>
    );
  }
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 16,
        paddingBottom: layout.compact ? 28 : 20,
      }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      <View
        style={{
          gap: 16,
          maxWidth: 780,
          width: '100%',
          alignSelf: 'center',
        }}
      >
        {header}
        {content}
      </View>
    </ScrollView>
  );
}
