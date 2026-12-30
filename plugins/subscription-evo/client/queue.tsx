import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Icon } from '@getpaseo/plugin/client/ui';
import { useTranslation, type PluginAgentPanelProps } from '@getpaseo/plugin/client';
import type { Job } from '../shared/model';
import { localDate, messages, reasons, statusColors, useCopy } from './messages';

type Theme = PluginAgentPanelProps['theme'];
type ActionName = 'withdraw' | 'cancel' | 'up';

/** Small native-style actions used in panels, popovers, and compact bottom sheets. */
export function QueueAction({
  theme,
  compact,
  title,
  icon,
  label,
  disabled = false,
  expanded,
  onPress,
}: {
  theme: Theme;
  compact: boolean;
  title: string;
  icon?: string;
  label?: string;
  disabled?: boolean;
  expanded?: boolean;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled, ...(expanded === undefined ? {} : { expanded }) }}
      disabled={disabled}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexDirection: 'row',
        gap: 5,
        alignItems: 'center',
        justifyContent: 'center',
        alignSelf: 'flex-start',
        flexShrink: 0,
        minHeight: compact ? 36 : 28,
        minWidth: compact ? 36 : 28,
        paddingHorizontal: compact ? 8 : 7,
        borderRadius: 6,
        opacity: disabled ? 0.45 : 1,
        backgroundColor: pressed || hovered || expanded ? theme.colors.surface2 : 'transparent',
      })}
    >
      {icon ? <Icon name={icon} size={14} color={theme.colors.foregroundMuted} /> : null}
      {label ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function QueueHeader({
  theme,
  compact,
  section,
  count,
  editing,
  busy,
  onNavigate,
}: {
  theme: Theme;
  compact: boolean;
  section: 'compose' | 'queue';
  count: number;
  editing: boolean;
  busy: boolean;
  onNavigate(): void;
}) {
  const c = useCopy();
  const [hovered, setHovered] = useState(false);
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        minHeight: compact ? 36 : 28,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1, minWidth: 0 }}>
        <Icon
          name={section === 'queue' ? 'ListOrdered' : editing ? 'Pencil' : 'Clock'}
          size={15}
          color={theme.colors.foregroundMuted}
        />
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            color: theme.colors.foreground,
            fontSize: 13,
            lineHeight: 18,
            fontWeight: '600',
          }}
        >
          {section === 'queue'
            ? c('队列', 'Queue')
            : editing
              ? c('编辑消息', 'Edit message')
              : c('稍后发送', 'Send later')}
        </Text>
        {section === 'queue' ? <Count theme={theme} value={count} /> : null}
      </View>
      {section === 'queue' ? (
        <QueueAction
          theme={theme}
          compact={compact}
          title={c('稍后发送', 'Send later')}
          icon={editing ? 'Pencil' : 'Plus'}
          label={editing ? c('继续编辑', 'Continue editing') : c('新消息', 'New message')}
          disabled={busy}
          onPress={onNavigate}
        />
      ) : count > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={c(`队列 ${count}`, `Queue ${count}`)}
          disabled={busy}
          accessibilityState={{ disabled: busy }}
          onPress={onNavigate}
          onHoverIn={() => setHovered(true)}
          onHoverOut={() => setHovered(false)}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            paddingHorizontal: 8,
            minHeight: compact ? 36 : 28,
            flexShrink: 0,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: pressed || hovered ? theme.colors.surface2 : theme.colors.surface1,
            opacity: busy ? 0.45 : 1,
          })}
        >
          <Icon name="ListOrdered" size={14} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 18 }}>
            {c('队列', 'Queue')}
          </Text>
          <Count theme={theme} value={count} />
        </Pressable>
      ) : null}
    </View>
  );
}

function Count({ theme, value }: { theme: Theme; value: number }) {
  return (
    <View
      style={{
        minWidth: 18,
        height: 18,
        paddingHorizontal: 5,
        borderRadius: 4,
        backgroundColor: theme.colors.surface2,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          lineHeight: 14,
          textAlign: 'center',
        }}
      >
        {value}
      </Text>
    </View>
  );
}

function stateColor(theme: Theme, state: string) {
  const colors = statusColors(theme);
  if (state === 'sending') return colors.success;
  if (state === 'quota-auth' || state === 'quota-account-changed' || state.startsWith('error-')) {
    return colors.danger;
  }
  if (
    state === 'paused' ||
    state === 'permission' ||
    state === 'provider-unavailable' ||
    state === 'approval' ||
    state === 'connection-retry' ||
    state === 'outcome-unknown' ||
    state === 'delivery-review' ||
    state === 'receipt-found-review' ||
    state === 'quota-unknown' ||
    state === 'quota-check-failed' ||
    state === 'quota-network' ||
    state === 'quota-session-unloaded' ||
    state === 'quota-report-missing' ||
    state === 'quota-windows-missing' ||
    state === 'quota-exhausted' ||
    state === 'quota-awaiting-exhaustion' ||
    state === 'user-paused' ||
    state === 'session-changed' ||
    state === 'manual-input' ||
    state === 'turn-canceled'
  ) {
    return colors.warning;
  }
  return colors.muted;
}

type QueueProps = {
  theme: Theme;
  compact: boolean;
  busy: boolean;
  jobs: Job[];
  now: number;
  editingId?: string;
  editDisabled: boolean;
  onEdit(job: Job): void;
  onAction(job: Job, action: ActionName): void;
  onCopy(text: string): void;
};

export function QueueList(props: QueueProps) {
  const { theme, compact, busy, jobs, onCopy } = props;
  const c = useCopy();
  const [history, setHistory] = useState(false);
  const pending = jobs.filter((j) => ['queued', 'dispatching', 'unknown'].includes(j.status));
  const past = jobs
    .filter((j) => !['queued', 'dispatching', 'unknown'].includes(j.status))
    .slice(-30)
    .reverse();
  const row = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 };
  return (
    <View style={{ gap: 10 }}>
      {pending.length ? (
        pending.map((job, index) => <QueueItem {...props} key={job.id} job={job} index={index} />)
      ) : (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingVertical: 14,
            paddingHorizontal: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Icon name="Clock" size={14} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            {c('没有排队消息', 'No queued messages')}
          </Text>
        </View>
      )}
      {past.length ? (
        <View
          style={{
            ...row,
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingTop: 6,
          }}
        >
          <QueueAction
            theme={theme}
            compact={compact}
            title={history ? c('收起历史', 'Hide history') : c('发送历史', 'Delivery history')}
            icon={history ? 'ChevronUp' : 'History'}
            label={c(`历史 (${past.length})`, `History (${past.length})`)}
            expanded={history}
            disabled={busy}
            onPress={() => setHistory(!history)}
          />
        </View>
      ) : null}
      {history
        ? past.map((job) => (
            <View
              key={job.id}
              style={{
                gap: 4,
                padding: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <View style={{ ...row, justifyContent: 'space-between' }}>
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    flex: 1,
                    minWidth: 0,
                  }}
                >
                  <Text
                    style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}
                  >
                    {c(
                      ...(reasons[job.wait === 'withdrawn' ? 'withdrawn' : job.status] ?? [
                        job.status,
                        job.status,
                      ]),
                    )}
                  </Text>
                </View>
                <QueueAction
                  theme={theme}
                  compact={compact}
                  title={c('复制完整内容', 'Copy full message')}
                  icon="Copy"
                  disabled={busy}
                  onPress={() => onCopy(job.frozenText ?? job.text)}
                />
              </View>
              <Text
                selectable
                numberOfLines={3}
                style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}
              >
                {job.text}
              </Text>
            </View>
          ))
        : null}
    </View>
  );
}

function QueueItem({ job, index, ...props }: QueueProps & { job: Job; index: number }) {
  const { theme, compact, busy, now } = props;
  const c = useCopy();
  const { locale } = useTranslation(messages);
  const [more, setMore] = useState(false);
  const [full, setFull] = useState(false);
  const recovering = job.status === 'queued' && Boolean(job.recoveryAttempts);
  const isQueued = job.status === 'queued' && !recovering;
  const state = recovering
    ? 'outcome-unknown'
    : job.paused && job.source === 'user'
      ? 'edit-to-schedule'
      : job.wait;
  const status = !['time', 'queued'].includes(state)
    ? c(...(reasons[state] ?? [state, state]))
    : '';
  const retrySeconds =
    job.quotaRetryAt !== undefined && state.startsWith('quota-')
      ? Math.ceil((job.quotaRetryAt - now) / 1000)
      : null;
  const delay = job.trigger.kind === 'quota' ? job.trigger.delay : null;
  const minutes = delay
    ? delay.min === delay.max
      ? String(delay.min)
      : `${delay.min}–${delay.max}`
    : '';
  const timing =
    job.dueAt !== null && job.trigger.kind !== 'idle'
      ? localDate(job.dueAt, locale, now)
      : delay
        ? c(`额度恢复后 ${minutes} 分钟`, `${minutes} min after quota recovers`)
        : job.trigger.kind === 'at'
          ? localDate(job.trigger.at, locale, now)
          : c('会话空闲时', 'When the conversation is idle');
  const action = (name: ActionName) => {
    setMore(false);
    props.onAction(job, name);
  };
  const base = { theme, compact, disabled: busy };
  const tone = stateColor(theme, state);
  return (
    <View
      style={{
        gap: 8,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Icon
          name={
            job.trigger.kind === 'quota'
              ? 'Gauge'
              : job.trigger.kind === 'idle'
                ? 'MessageSquare'
                : 'Clock'
          }
          size={13}
          color={theme.colors.foregroundMuted}
        />
        <Text
          style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18, flex: 1 }}
        >
          {timing}
        </Text>
      </View>
      <Text
        selectable
        numberOfLines={full ? undefined : 3}
        style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 21 }}
      >
        {job.text}
      </Text>
      {status ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: tone,
            }}
          />
          <Text style={{ color: tone, fontSize: 12, lineHeight: 18, flex: 1 }}>
            {retrySeconds === null
              ? status
              : retrySeconds > 0
                ? c(
                    `${status} · 约 ${retrySeconds} 秒后再查`,
                    `${status} · Next check in ~${retrySeconds}s`,
                  )
                : c(`${status} · 等待下一次查询`, `${status} · Next check pending`)}
          </Text>
        </View>
      ) : null}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 4,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 2,
            flex: 1,
            minWidth: 0,
          }}
        >
          {isQueued && job.source === 'user' ? (
            <QueueAction
              {...base}
              icon="Pencil"
              label={c('编辑', 'Edit')}
              title={
                props.editingId === job.id ? c('继续编辑', 'Continue editing') : c('编辑', 'Edit')
              }
              disabled={
                busy || props.editDisabled || Boolean(props.editingId && props.editingId !== job.id)
              }
              onPress={() => props.onEdit(job)}
            />
          ) : null}
          {isQueued ? (
            <QueueAction
              {...base}
              title={c('撤回', 'Withdraw')}
              icon="Undo2"
              label={c('撤回', 'Withdraw')}
              onPress={() => action('withdraw')}
            />
          ) : null}
          {job.status === 'unknown' || recovering ? (
            <QueueAction
              {...base}
              title={c('检查后移出队列', 'Dismiss after review')}
              label={c('检查后移出队列', 'Dismiss after review')}
              onPress={() => action('cancel')}
            />
          ) : null}
        </View>
        <QueueAction
          {...base}
          title={c('更多操作', 'More actions')}
          icon="Ellipsis"
          expanded={more}
          onPress={() => setMore(!more)}
        />
      </View>
      {more ? (
        <View
          style={{ gap: 2, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 5 }}
        >
          <QueueAction
            {...base}
            title={full ? c('收起正文', 'Collapse message') : c('查看全文', 'Show full message')}
            icon={full ? 'ChevronUp' : 'AlignLeft'}
            label={full ? c('收起正文', 'Collapse message') : c('查看全文', 'Show full message')}
            onPress={() => {
              setFull(!full);
              setMore(false);
            }}
          />
          <QueueAction
            {...base}
            title={c('复制完整内容', 'Copy full message')}
            icon="Copy"
            label={c('复制', 'Copy')}
            onPress={() => {
              setMore(false);
              props.onCopy(job.frozenText ?? job.text);
            }}
          />
          {isQueued && index > 0 ? (
            <QueueAction
              {...base}
              title={c('上移', 'Move up')}
              icon="ArrowUp"
              label={c('上移', 'Move up')}
              onPress={() => action('up')}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
