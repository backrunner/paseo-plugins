import { defineTranslations, useTranslation, type PluginHostProps } from '@getpaseo/plugin/client';

export const messages = defineTranslations({
  resources: {
    en: {
      queue: 'Evo queue',
      send: 'Queue a message',
      goal: 'Manage a goal',
      retry: 'Manage retries',
      later: 'Send later',
      pending: 'Queue · {{count}}',
      automation: 'Continuation settings',
      launch: 'Schedule start',
      launches: 'Scheduled conversations',
      scheduledCount: 'Scheduled · {{count}}',
      workspaceBadge: 'Evo queue & starts',
    },
    'zh-CN': {
      queue: 'Evo 队列',
      send: '将消息加入队列',
      goal: '管理目标',
      retry: '管理重试',
      later: '稍后发送',
      pending: '队列 · {{count}}',
      automation: '续跑设置',
      launch: '定时开始',
      launches: '定时新对话',
      scheduledCount: '定时新对话 · {{count}}',
      workspaceBadge: 'Evo 定时与队列',
    },
  },
});
export function useCopy() {
  const { locale } = useTranslation(messages);
  return (zh: string, en: string) => (locale.startsWith('zh') ? zh : en);
}
export function statusColors(theme: PluginHostProps['theme']) {
  return {
    success: theme.colors.statusSuccess ?? theme.colors.accent,
    warning: theme.colors.statusWarning ?? theme.colors.foregroundMuted,
    danger: theme.colors.statusDanger,
    muted: theme.colors.foregroundMuted,
  };
}
export function localDate(at: number, locale: string, now: number) {
  const date = new Date(at);
  const today = new Date(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(today.getDate() + 1);
  const zh = locale.startsWith('zh');
  const day =
    date.toDateString() === today.toDateString()
      ? zh
        ? '今天'
        : 'Today'
      : date.toDateString() === tomorrow.toDateString()
        ? zh
          ? '明天'
          : 'Tomorrow'
        : date.toLocaleDateString(locale, {
            month: 'short',
            day: 'numeric',
            ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' as const } : {}),
          });
  return `${day} ${date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })}`;
}
export function relativeMinutes(targetMs: number, now: number, zh: boolean) {
  const diffMin = Math.round((targetMs - now) / 60_000);
  if (diffMin <= 0) return null;
  if (diffMin < 60) return zh ? `约 ${diffMin} 分钟后` : `In ~${diffMin} min`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) {
    return zh
      ? `约 ${hours} 小时${mins ? ` ${mins} 分钟` : ''}后`
      : `In ~${hours}h${mins ? ` ${mins}m` : ''}`;
  }
  const days = Math.round(diffMin / 1440);
  return zh ? `约 ${days} 天后` : `In ~${days}d`;
}
export const reasons: Record<string, [string, string]> = {
  queued: ['排队中', 'Queued'],
  approval: ['等待允许发送', 'Waiting for delivery approval'],
  'user-paused': [
    '已暂停发送，正在运行的回合不受影响',
    'Delivery paused; the current turn is unchanged',
  ],
  paused: ['已暂停', 'Paused'],
  'edit-to-schedule': [
    '保留待确认，编辑并保存后安排发送',
    'Held for review. Edit and save to schedule.',
  ],
  busy: ['等待会话空闲', 'Waiting for idle'],
  'provider-unavailable': [
    '等待 provider 恢复可用',
    'Waiting for the provider to become available',
  ],
  permission: ['等待权限处理，自动发送已暂停', 'Permission pending; automation paused'],
  time: ['等待发送时间', 'Waiting for time'],
  'idle-check': ['确认会话空闲', 'Checking idle state'],
  'connection-retry': ['等待重新连接后发送', 'Waiting to reconnect before sending'],
  'quota-unknown': [
    '额度信息暂不可用或无效，等待恢复后发送',
    'Quota unavailable or invalid; waiting for recovery',
  ],
  'quota-auth': [
    '额度查询鉴权异常，等待恢复后发送',
    'Quota authentication error; waiting for recovery',
  ],
  'quota-check-failed': [
    '额度查询失败，稍后自动重试',
    'Quota check failed; retrying automatically',
  ],
  'quota-windows-missing': [
    '额度窗口不完整，等待恢复后发送',
    'Quota windows incomplete; waiting for recovery',
  ],
  'quota-exhausted': ['等待额度恢复', 'Waiting for quota recovery'],
  'quota-poll-wait': ['等待额度查询', 'Waiting for a quota check'],
  'quota-awaiting-exhaustion': [
    '等待下一次额度耗尽及恢复',
    'Waiting for the next exhaustion and recovery',
  ],
  'quota-account-changed': ['额度账户变化，暂不发送', 'Quota account changed; holding delivery'],
  'session-changed': [
    '会话有新输入或 provider 变化，请检查后恢复',
    'New input or provider change; review before resuming',
  ],
  'manual-input': [
    '新输入已暂停自动续跑，已安排的消息仍按条件发送',
    'New input paused continuation; scheduled messages remain authorized',
  ],
  'outcome-unknown': [
    '发送结果不明确，已停止重发，请检查会话',
    'Delivery outcome unknown; inspect the conversation',
  ],
  'receipt-found': ['已确认消息到达', 'Message receipt found'],
  'receipt-found-review': ['已确认消息到达，请检查后恢复', 'Receipt found; review before resuming'],
  'turn-canceled': ['回合已取消，自动发送暂停', 'Turn canceled; automation paused'],
  'retry-budget': ['已达到重试上限', 'Retry limit reached'],
  'error-auth': ['需要处理登录或权限错误', 'Authentication needs attention'],
  'error-context': ['需要处理上下文长度错误', 'Context limit needs attention'],
  'error-unknown': ['错误无法安全分类，已暂停', 'Unrecognized error; paused'],
  'error-quota': ['额度耗尽，自动恢复未启用', 'Quota exhausted; recovery disabled'],
  'queue-already-pending': ['已有排队消息，没有追加续跑', 'A queued message already exists'],
  'goal-report-missing': [
    '未获得有效进展报告，请检查目标',
    'No valid progress report; review the goal',
  ],
  'goal-needs-review': ['目标需要人工处理', 'Goal needs attention'],
  'goal-queue-conflict': [
    '先处理已有队列，再恢复目标',
    'Resolve queued messages before resuming the goal',
  ],
  'delivery-review': [
    '发送后状态无法核实，请检查会话',
    'Post-delivery state unavailable; review the conversation',
  ],
  archived: ['会话已归档', 'Session archived'],
  'session-closed': [
    '会话已关闭，已安排的消息仍按条件发送',
    'Session closed; scheduled messages remain authorized',
  ],
  sending: ['正在发送', 'Sending'],
  'queued-on-host': ['已提交至宿主排队', 'Queued on host'],
  sent: ['已发送', 'Sent'],
  canceled: ['已取消', 'Canceled'],
  withdrawn: ['已撤回', 'Withdrawn'],
  expired: ['已过期', 'Expired'],
};
