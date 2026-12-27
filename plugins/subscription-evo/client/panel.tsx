import {
  Component,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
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
  copyText,
  useToast,
} from '@getpaseo/plugin/client/ui';
import * as api from '../shared/contracts';
import { freshPolicy, Trigger as TriggerSchema, type Job, type Trigger } from '../shared/model';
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
import {
  continuationDraft,
  ContinuationFields,
  hasContinuation,
  validateContinuation,
  type ContinuationDraft,
} from './continuation';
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
  grow = false,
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
  grow?: boolean;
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
        paddingHorizontal: dense ? (compact ? 8 : 9) : 14,
        paddingVertical: dense ? (compact ? 5 : 4) : compact ? 10 : 7,
        borderRadius: 6,
        backgroundColor: pressed
          ? primary
            ? theme.colors.accent
            : theme.colors.surface2
          : inactiveBg,
        minHeight: dense ? (compact ? 32 : 28) : compact ? 42 : 36,
        justifyContent: 'center',
        ...(fullWidth
          ? { width: '100%' as const, alignSelf: 'stretch' as const }
          : grow
            ? { flex: 1, minWidth: 0 }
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
type RuleEditor = {
  provider: string;
  draft: ContinuationDraft | null;
  update: Dispatch<SetStateAction<ContinuationDraft | null>>;
};
export function AutomationEditor(
  props: PluginSurfaceProps & { agentId: string; editor: RuleEditor },
) {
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
  fixedSection?: 'rules';
  editor?: RuleEditor;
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
  editor,
}: PanelProps) {
  const c = useCopy();
  const { locale } = useTranslation(messages);
  const toast = useSafeToast();
  const queryClient = useQueryClient();
  const colors = statusColors(theme);
  const cachedProvider = useAgent(agentId, (a) => a.provider);
  const codex = (editor?.provider ?? cachedProvider) === 'codex';
  const [composer] = useSafeComposers({ agentId });
  const paseo = usePaseo();
  const draftKey = `${paseo.agents.ref(agentId).address.serverId}:${agentId}`;
  const settings = useSettings(api.connection);
  const read = useRpc(api.view),
    add = useRpc(api.submit),
    edit = useRpc(api.edit),
    revise = useRpc(api.revise),
    save = useRpc(api.policy),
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
  const rules = editor?.draft;
  const [rulesReload, setRulesReload] = useState(0);

  const focused = useSyncExternalStore(
    subscribeFocus,
    () => getFocus(draftKey),
    () => getFocus(draftKey),
  );
  useEffect(() => {
    if (focused && surface === 'panel') {
      if (!fixedSection) setSection(focused.section);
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

  const atParts = at.split(' ');
  const atDate = atParts[0] ?? '';
  const atTime = atParts[1] ?? '';
  const atPreview = mode === 'at' ? parseAtPreview(at) : { at: null, error: null };
  const relativePreview =
    atPreview.at !== null
      ? relativeMinutes(atPreview.at, Date.now(), locale.startsWith('zh'))
      : null;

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
  const showContinuationStatus = hasContinuation(policy);
  const currentRules = rules ?? continuationDraft(policy);
  const validation = validateContinuation(currentRules, codex);
  // Queue activity in another conversation also advances the store revision.
  // Only reuse the latest revision when the policy we started from is intact.
  const staleRules = !!rules && JSON.stringify(rules.base) !== JSON.stringify(policy);
  const rulesDisabled = busy || isReconnecting || staleRules;

  const showComposeFooter = Boolean(
    !showSetupForm && query.data?.connected && section === 'compose',
  );
  const inlineError = showComposeFooter ? fatalError : actionError || fatalError;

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

  const footer = showComposeFooter ? (
    <View style={{ gap: 8 }}>
      {actionError ? (
        <Text selectable accessibilityLiveRegion="polite" style={{ ...hint, color: colors.danger }}>
          {actionError}
        </Text>
      ) : pendingRequest.current ? (
        <Text style={hint}>
          {c('保存结果尚未确认，请重试原操作', 'Save is unconfirmed. Retry the same action.')}
        </Text>
      ) : null}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'flex-end',
          gap: 8,
        }}
      >
        {editing ? (
          <Button
            {...buttonProps}
            quiet={!layout.compact}
            title={c('放弃编辑', 'Discard edit')}
            disabled={busy || Boolean(pendingRequest.current)}
            action={finishEditor}
          />
        ) : null}
        <Button
          {...buttonProps}
          primary
          grow={layout.compact && Boolean(editing)}
          fullWidth={layout.compact && !editing}
          displayTitle={editing ? c('保存修改', 'Save changes') : c('安排发送', 'Schedule')}
          title={editing ? c('保存修改', 'Save changes') : c('安排发送', 'Schedule message')}
          disabled={!text.trim() || (editChanged && !pendingRequest.current)}
          action={() => {
            void submit();
          }}
        />
      </View>
    </View>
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
      {inlineError ? (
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
            {inlineError}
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
          {showContinuationStatus && policy.notice && !policy.paused ? (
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
              <Icon name="CirclePause" size={16} color={colors.warning} />
              <View style={{ flex: 1, minWidth: 120 }}>
                <Text style={{ ...label, color: fg, fontWeight: '500' }}>
                  {section === 'rules'
                    ? [c('已暂停', 'Paused'), policy.notice && reason(policy.notice)]
                        .filter(Boolean)
                        .join(' · ')
                    : c('本会话自动继续已暂停', 'Continuation paused for this session')}
                </Text>
                {section === 'rules' ? (
                  <Text style={hint}>
                    {c('恢复后仅处理新的中断。', 'Only future interruptions will trigger a retry.')}
                  </Text>
                ) : policy.notice ? (
                  <Text style={hint}>{reason(policy.notice)}</Text>
                ) : null}
              </View>
              <QueueAction
                theme={theme}
                compact={layout.compact}
                disabled={busy || isReconnecting || !!rules || (codex && !policy.nativeGoalOff)}
                icon="Play"
                title={c('检查后恢复', 'Resume after review')}
                label={c('恢复', 'Resume')}
                onPress={() => {
                  void run(async () => {
                    await save({
                      agentId,
                      revision: state!.revision,
                      values: { ...policy, paused: false },
                    });
                    toast.show(c('已恢复本会话自动继续', 'Continuation resumed'), {
                      variant: 'success',
                    });
                  });
                }}
              />
            </View>
          ) : null}
          {section === 'compose' ? (
            <View style={{ gap: layout.compact ? 9 : 10 }}>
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
                style={{
                  ...input,
                  minHeight: layout.compact ? 72 : 84,
                  maxHeight: layout.compact ? 116 : 168,
                  textAlignVertical: 'top',
                }}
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
                <View style={{ gap: layout.compact ? 7 : 8 }}>
                  <View style={{ ...row, gap: layout.compact ? 5 : 6 }}>
                    {[10, 30, 60, 120].map((minutes) => (
                      <Button
                        {...buttonProps}
                        key={minutes}
                        dense
                        selected={preset === String(minutes)}
                        title={c(`${minutes} 分钟后`, `In ${minutes} min`)}
                        displayTitle={
                          minutes === 60
                            ? layout.compact
                              ? c('1小时', '+1h')
                              : c('1 小时后', 'In 1 hour')
                            : minutes === 120
                              ? layout.compact
                                ? c('2小时', '+2h')
                                : c('2 小时后', 'In 2 hours')
                              : layout.compact
                                ? c(`${minutes}分`, `+${minutes}m`)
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
                      displayTitle={layout.compact ? c('明早 9:00', 'Tmrw 9:00') : undefined}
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
                <View style={{ gap: layout.compact ? 7 : 8 }}>
                  <View style={{ ...row, gap: layout.compact ? 5 : 6 }}>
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
          {section === 'rules' && editor ? (
            <View style={{ gap: 12 }}>
              <ContinuationFields
                key={`${rulesReload}:${currentRules.base.delay.min}:${currentRules.base.delay.max}`}
                theme={theme}
                compact={layout.compact}
                draft={currentRules}
                validation={validation}
                codex={codex}
                disabled={rulesDisabled}
                changed={!!rules}
                onChange={(change) => {
                  editor.update((previous) => {
                    const base = continuationDraft(previous?.base ?? policy);
                    const updated = { ...(previous ?? base), ...change };
                    if (!updated.retry && !updated.quotaResume && !base.retry && !base.quotaResume)
                      return null;
                    return JSON.stringify(updated) === JSON.stringify(base) ? null : updated;
                  });
                }}
              />
              {staleRules ? (
                <Text style={{ ...hint, color: colors.warning }}>
                  {c(
                    '会话状态或设置已变化，请重新载入后再修改。',
                    'This conversation changed. Reload settings before editing.',
                  )}
                </Text>
              ) : null}
              {rules ? (
                <View style={{ ...row, justifyContent: 'flex-end', marginBottom: 8 }}>
                  <Button
                    {...buttonProps}
                    quiet
                    title={
                      staleRules
                        ? c('重新载入设置', 'Reload settings')
                        : c('放弃修改', 'Discard changes')
                    }
                    action={() => {
                      setError('');
                      editor.update(null);
                      setRulesReload((n) => n + 1);
                    }}
                  />
                  <Button
                    {...buttonProps}
                    primary
                    title={
                      validation.paused
                        ? c('保存并保持暂停', 'Save and stay paused')
                        : c('保存设置', 'Save settings')
                    }
                    disabled={rulesDisabled || !validation.values}
                    action={() => {
                      const values = validation.values;
                      if (!values || rulesDisabled || !state) return;
                      void run(async () => {
                        await save({ agentId, revision: state.revision, values });
                        editor.update((latest) => (latest === rules ? null : latest));
                        setRulesReload((n) => n + 1);
                        toast.show(
                          !values.automatic
                            ? c('已关闭本会话自动继续', 'Auto-resume turned off')
                            : values.paused
                              ? c(
                                  '设置已保存，自动继续仍暂停',
                                  'Saved. Auto-resume is still paused.',
                                )
                              : showContinuationStatus
                                ? c('自动继续设置已保存', 'Auto-resume settings saved')
                                : c('已开启本会话自动继续', 'Auto-resume turned on'),
                          { variant: 'success' },
                        );
                      });
                    }}
                  />
                </View>
              ) : null}
            </View>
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
        {footer}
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
              flexShrink: 0,
              paddingHorizontal: pad,
              paddingTop: layout.compact ? 8 : 10,
              paddingBottom: 8,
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
            paddingTop: layout.compact ? 10 : 12,
            paddingBottom: footer ? 12 : layout.compact ? 20 : 14,
            gap: layout.compact ? 10 : 12,
          }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          {content}
        </ScrollView>
        {footer ? (
          <View
            style={{
              flexShrink: 0,
              paddingHorizontal: pad,
              paddingTop: 10,
              paddingBottom: layout.compact ? 12 : 10,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
            }}
          >
            {footer}
          </View>
        ) : null}
      </View>
    );
  }
  const panelPad = layout.compact ? 14 : 16;
  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
      {header ? (
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: panelPad,
            paddingTop: layout.compact ? 10 : 12,
            paddingBottom: 10,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <View style={{ maxWidth: 780, width: '100%', alignSelf: 'center' }}>{header}</View>
        </View>
      ) : null}
      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{
          padding: panelPad,
          paddingBottom: footer ? 14 : layout.compact ? 28 : 20,
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <View
          style={{
            gap: layout.compact ? 12 : 16,
            maxWidth: 780,
            width: '100%',
            alignSelf: 'center',
          }}
        >
          {content}
        </View>
      </ScrollView>
      {footer ? (
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: panelPad,
            paddingTop: 10,
            paddingBottom: layout.compact ? 14 : 12,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <View style={{ maxWidth: 780, width: '100%', alignSelf: 'center' }}>{footer}</View>
        </View>
      ) : null}
    </View>
  );
}
