import { defineTranslations, useTranslation, type PluginHostProps } from '@getpaseo/plugin/client';

export const messages = defineTranslations({
  resources: {
    en: {
      queue: 'Evo queue',
      send: 'Queue a message',
      retry: 'Configure auto-resume for this conversation',
      later: 'Send later',
      pending: 'Queue · {{count}}',
      automation: 'Auto-resume',
      launch: 'Schedule start',
      launches: 'Scheduled conversations',
      scheduledCount: 'Scheduled · {{count}}',
      workspaceBadge: 'Evo queue & starts',
      usage: 'Token usage',
      pricing: 'Pricing & data',
    },
    'zh-CN': {
      queue: 'Evo 队列',
      send: '将消息加入队列',
      retry: '设置本会话的自动继续',
      later: '稍后发送',
      pending: '队列 · {{count}}',
      automation: '自动继续',
      launch: '定时开始',
      launches: '定时新对话',
      scheduledCount: '定时新对话 · {{count}}',
      workspaceBadge: 'Evo 定时与队列',
      usage: 'Token 用量',
      pricing: '单价与数据',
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
export const errorMessages: Record<string, [string, string]> = {
  'wrong-daemon': [
    '配置的 Paseo 目录属于其他主机',
    'Configured Paseo home belongs to another host',
  ],
  'unsafe-home': [
    '仅支持本机 Paseo 目录且凭据权限必须安全',
    'Only a local Paseo home with valid permissions is supported',
  ],
  'daemon-incompatible': [
    '当前 Paseo 主机版本不支持此插件所需能力',
    'This Paseo host does not support required features',
  ],
  'storage-corrupt': ['队列存储文件异常，无法读取', 'Queue storage could not be opened'],
  'storage-fault': ['队列存储异常，已停止自动发送', 'Queue storage fault; delivery stopped'],
  'settings-invalid': ['连接配置无效，请重新连接', 'Connection settings are invalid'],
  'settings-read-failed': ['无法读取连接配置', 'Unable to read connection settings'],
};
export const reasons: Record<string, [string, string]> = {
  queued: ['排队中', 'Queued'],
  approval: ['等待允许发送', 'Waiting for approval'],
  'user-paused': ['已暂停', 'Paused'],
  paused: ['已暂停', 'Paused'],
  'edit-to-schedule': ['编辑并保存后安排发送', 'Edit and save to schedule'],
  busy: ['等待会话空闲', 'Waiting for idle'],
  'provider-unavailable': ['等待 provider 可用', 'Waiting for provider'],
  permission: ['等待权限处理', 'Waiting for permission'],
  'permission-requested': [
    '会话曾请求权限，请检查后恢复',
    'Permission requested. Review before resuming.',
  ],
  time: ['等待发送时间', 'Waiting for time'],
  'idle-check': ['确认会话空闲', 'Checking idle state'],
  'connection-retry': ['等待主机重连', 'Waiting to reconnect'],
  'quota-unknown': ['等待额度信息', 'Waiting for quota info'],
  'quota-auth': ['额度鉴权异常，等待恢复', 'Quota auth error; waiting'],
  'quota-check-failed': ['额度查询失败', 'Quota check failed'],
  'quota-network': ['额度服务暂时不可用', 'Quota service temporarily unavailable'],
  'quota-session-unloaded': [
    '会话未加载，无法确认额度账户，请重新加载会话',
    'Reload the conversation to identify its quota account',
  ],
  'quota-report-missing': [
    '无法确认原账户的额度报告',
    'Could not verify the original quota report',
  ],
  'quota-windows-missing': ['等待完整额度信息', 'Waiting for quota windows'],
  'quota-exhausted': ['等待额度恢复', 'Waiting for quota recovery'],
  'quota-poll-wait': ['等待额度查询', 'Waiting for quota check'],
  'quota-awaiting-exhaustion': ['等待下次额度恢复', 'Waiting for next recovery'],
  'quota-account-changed': ['额度账户已变更', 'Quota account changed'],
  'session-changed': ['会话已变更，请检查后恢复', 'Session changed; review before resuming'],
  'manual-input': ['检测到手动输入', 'Manual input detected'],
  'outcome-unknown': ['等待确认发送结果', 'Confirming delivery'],
  'receipt-found': ['已确认送达', 'Delivery confirmed'],
  'receipt-found-review': ['已确认送达', 'Delivery confirmed'],
  'turn-canceled': ['回合已取消', 'Turn canceled'],
  'retry-budget': ['已达重试上限', 'Retry limit reached'],
  'error-auth': ['登录或权限异常', 'Authentication error'],
  'error-context': ['上下文超出限制', 'Context limit reached'],
  'error-unknown': ['发生未知错误', 'Unrecognized error'],
  'error-transient': ['遇到临时错误', 'Temporary error'],
  'error-quota': ['额度已耗尽', 'Quota exhausted'],
  'queue-already-pending': ['已有排队消息', 'Queued message pending'],
  'delivery-review': ['等待同步状态', 'Syncing status'],
  'post-send-sync': ['已发送', 'Sent'],
  archived: ['会话已归档', 'Session archived'],
  'session-closed': ['会话已关闭', 'Session closed'],
  sending: ['正在发送', 'Sending'],
  'queued-on-host': ['已提交至宿主排队', 'Queued on host'],
  sent: ['已发送', 'Sent'],
  canceled: ['已取消', 'Canceled'],
  withdrawn: ['已撤回', 'Withdrawn'],
  expired: ['已过期', 'Expired'],
};
