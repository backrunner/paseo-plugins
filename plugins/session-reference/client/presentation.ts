import type { PluginComposer } from '@getpaseo/plugin/client';
import type { PluginAttachmentItem, RpcOutput } from '@getpaseo/plugin';
import type { searchSessions, SessionSummary, WorkspaceMatch } from '../shared/contracts';

type Item = RpcOutput<typeof searchSessions>['items'][number];

const COMBINING_MARK_RE = (() => {
  try {
    return new RegExp('[\\p{Mark}\\u200d\\ufe0f]', 'u');
  } catch {
    return /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f\u200d\ufe0f]/;
  }
})();

function charUnits(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  return COMBINING_MARK_RE.test(ch) ? 0 : /[MW@#%]/.test(ch) ? 1.5 : cp > 255 ? 2 : 1;
}

function measureWidth(chars: readonly string[]): number {
  let width = 0;
  for (const ch of chars) width += charUnits(ch);
  return width;
}

// Paseo places the title and subtitle on one line, with a non-shrinking
// title. Bound its visual width so long CJK titles leave room in a narrow picker.
// When `query` is provided, keep a match-centered window if the matched keyword
// falls past the prefix budget so Paseo's local Combobox filter never drops the row.
export function compactTitle(value: string, budget = 26, query = ''): string {
  const safeValue = typeof value === 'string' ? value : '';
  const safeQuery = typeof query === 'string' ? query : '';
  const clean = safeValue
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(clean);
  if (measureWidth(chars) <= budget) return clean;

  const words = safeQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length > 0) {
    const lower = clean.toLocaleLowerCase();
    let matchCharIndex = -1;
    let matchWord = '';
    for (const word of words) {
      const idx = lower.indexOf(word);
      if (idx >= 0) {
        const prefix = Array.from(clean.slice(0, idx));
        const end = Array.from(clean.slice(0, idx + word.length));
        if (measureWidth(end) > budget - 2) {
          matchCharIndex = prefix.length;
          matchWord = word;
          break;
        }
      }
    }
    if (matchCharIndex >= 0) {
      const wordChars = Array.from(matchWord);
      const wordWidth = measureWidth(wordChars);
      const innerBudget = Math.max(wordWidth, budget - 4);
      let start = matchCharIndex;
      let end = Math.min(chars.length, matchCharIndex + wordChars.length);
      let width = measureWidth(chars.slice(start, end));
      while (width < innerBudget && (start > 0 || end < chars.length)) {
        let progressed = false;
        if (start > 0 && width + charUnits(chars[start - 1]!) <= innerBudget) {
          start--;
          width += charUnits(chars[start]!);
          progressed = true;
        }
        if (end < chars.length && width + charUnits(chars[end]!) <= innerBudget) {
          width += charUnits(chars[end]!);
          end++;
          progressed = true;
        }
        if (!progressed) break;
      }
      const snippet = chars
        .slice(start, end)
        .join('')
        .replace(/^[\s\u200d]+|[\s\u200d]+$/gu, '');
      return `${start > 0 ? '…' : ''}${snippet}${end < chars.length ? '…' : ''}`;
    }
  }

  let result = '',
    width = 0;
  for (const ch of chars) {
    if (width + charUnits(ch) > budget - 2) break;
    result += ch;
    width += charUnits(ch);
  }
  return result.replace(/[\s\u200d]+$/u, '') + '…';
}

export function resolveLocale(language: string | null | undefined): string {
  if (typeof language !== 'string') return 'en';
  const trimmed = language.trim();
  if (!trimmed) return 'en';
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
      new Intl.DateTimeFormat(trimmed);
    }
    return trimmed;
  } catch {
    return 'en';
  }
}

export function directoryName(cwd: string): string {
  if (typeof cwd !== 'string') return '/';
  const directory = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = directory.split('/');
  return parts[parts.length - 1] || '/';
}

function formatRelativeFallback(
  amount: number,
  unit: 'minute' | 'hour' | 'day',
  chinese: boolean,
): string {
  if (unit === 'minute') return chinese ? `${amount}分钟前` : `${amount}m ago`;
  if (unit === 'hour') return chinese ? `${amount}小时前` : `${amount}h ago`;
  if (amount === 1) return chinese ? '昨天' : 'yesterday';
  return chinese ? `${amount}天前` : `${amount}d ago`;
}

function formatRelative(
  amount: number,
  unit: 'minute' | 'hour' | 'day',
  locale: string,
  chinese: boolean,
): string {
  if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
    try {
      return new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' }).format(
        -amount,
        unit,
      );
    } catch {
      // Fall through to pure JS formatting on runtimes with partial Intl data.
    }
  }
  return formatRelativeFallback(amount, unit, chinese);
}

export function timeLabel(timestamp: string, language: string, now = Date.now()): string {
  if (typeof timestamp !== 'string' || !timestamp) return '';
  const locale = resolveLocale(language);
  const chinese = locale.toLowerCase().startsWith('zh');
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  const elapsed = Math.max(0, now - date.getTime());
  if (elapsed < 60_000) return chinese ? '刚刚' : 'Just now';
  if (elapsed < 3_600_000) {
    return formatRelative(Math.floor(elapsed / 60_000), 'minute', locale, chinese);
  }
  if (elapsed < 86_400_000) {
    return formatRelative(Math.floor(elapsed / 3_600_000), 'hour', locale, chinese);
  }
  if (elapsed < 7 * 86_400_000) {
    return formatRelative(Math.floor(elapsed / 86_400_000), 'day', locale, chinese);
  }
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    try {
      return new Intl.DateTimeFormat(locale, {
        month: 'numeric',
        day: 'numeric',
        ...(sameYear ? {} : { year: 'numeric' as const }),
      }).format(date);
    } catch {
      // Fall through to pure JS date formatting.
    }
  }
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return sameYear ? `${month}/${day}` : `${date.getFullYear()}/${month}/${day}`;
}

export const SOURCE_ID = 'sessions';

export function attachedReferences(attachments?: PluginComposer['attachments']) {
  const map = new Map<string, string>();
  for (const att of attachments ?? []) {
    if (att?.sourceId !== SOURCE_ID || !att.item) continue;
    const id = extractAttachedAgentId(att.item);
    if (id) map.set(id, att.item.id);
  }
  return map;
}

export function extractAttachedAgentId(
  item: Pick<PluginAttachmentItem, 'id' | 'url'> | null | undefined,
): string | null {
  if (!item) return null;
  if (typeof item.url === 'string') {
    const urlMatch = item.url.match(/\/agent\/([^/?#]+)$/);
    if (urlMatch?.[1]) {
      try {
        return decodeURIComponent(urlMatch[1]);
      } catch {
        return urlMatch[1];
      }
    }
  }
  if (typeof item.id !== 'string' || !item.id) return null;
  const colon = item.id.indexOf(':');
  return colon > 0 ? item.id.slice(0, colon) : item.id || null;
}

export function toAttachmentItem(item: Item): PluginAttachmentItem {
  return {
    id: item.id,
    identifier: item.identifier,
    title: item.title,
    ...(typeof item.subtitle === 'string' && item.subtitle.length > 0
      ? { subtitle: item.subtitle }
      : {}),
    url: item.url,
    text: item.text,
    resourceType: item.resourceType,
  };
}

// Only the native menu needs a shortened title. The composer clips its own label.
export function composerAttachment(item: Item, language: string): PluginAttachmentItem {
  const presented = presentSession(item, language);
  return toAttachmentItem({ ...presented, title: item.title || presented.title });
}

function pickerPlace(
  match: WorkspaceMatch | undefined,
  name: string,
  chinese: boolean,
  query: string,
) {
  if (match === 'workspace') return chinese ? '当前工作区' : 'This workspace';
  if (match === 'directory') return chinese ? '同目录历史' : 'Same directory';
  return compactTitle(name, 20, query);
}

export function presentSession(item: Item, language: string, now = Date.now(), query = ''): Item {
  const locale = resolveLocale(language);
  const chinese = locale.toLowerCase().startsWith('zh');
  const rawTitle = item.title || (chinese ? '未命名会话' : 'Untitled conversation');
  const title = compactTitle(rawTitle, 26, query);
  if (!item.details) return { ...item, title };
  const cwd = typeof item.details.cwd === 'string' ? item.details.cwd : '';
  const project =
    item.details.projectName?.trim() || item.details.workspaceName?.trim() || directoryName(cwd);
  const parts = [pickerPlace(item.details.workspaceMatch, project, chinese, query)];
  // Native menus may persist the subtitle with the attachment. Echo just the
  // search terms for their local filter, never a verbatim history excerpt.
  if (item.details.messageMatch && query)
    parts.unshift((chinese ? '消息 · ' : 'Message · ') + query);

  // Keep provider / parent-path context visible when the user specifically searched for it,
  // so Paseo's native attachment Combobox never drops a server-matched item during local filtering.
  const safeQuery = typeof query === 'string' ? query : '';
  const qWords = safeQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (qWords.length > 0) {
    const hasMissingMatch = (field: string) => {
      const visible = `${item.identifier} ${title} ${parts.join(' ')}`.toLocaleLowerCase();
      const lower = field.toLocaleLowerCase();
      return qWords.some((word) => !visible.includes(word) && lower.includes(word));
    };
    for (const field of [project, item.details.provider, item.details.model]) {
      if (field && hasMissingMatch(field)) {
        parts.push(compactTitle(field, 22, query));
      }
    }
    const normalizedCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    const cwdParts = normalizedCwd.split('/').filter(Boolean);
    for (const seg of cwdParts.reverse()) {
      if (hasMissingMatch(seg)) {
        parts.unshift(compactTitle(seg, 16, safeQuery));
        break;
      }
    }
    // Keep terms from the original agent title or a hidden part of the
    // summary visible to the host's local filter.
    const visible = [item.identifier, title, ...parts].join(' ').toLowerCase();
    const missing = qWords.filter((word) => !visible.includes(word));
    if (missing.length) parts.push(missing.join(' '));
  }

  parts.push(timeLabel(item.details.timestamp, locale, now));
  if (item.details.status === 'running') parts.push(chinese ? '运行中' : 'Running');
  if (item.details.archived) parts.push(chinese ? '已归档' : 'Archived');

  const subtitle = parts.filter(Boolean).join(' · ');
  return { ...item, title, subtitle };
}

export function presentSummaryDescription(
  summary: SessionSummary,
  language: string,
  now = Date.now(),
  query = '',
): string {
  const locale = resolveLocale(language);
  const chinese = locale.toLowerCase().startsWith('zh');
  const place =
    summary.projectName?.trim() || summary.workspaceName?.trim() || directoryName(summary.cwd);
  const timestamp = summary.updatedAt || summary.lastUserMessageAt || '';
  const description = [
    summary.match ? compactTitle(summary.match.text, 48, query) : '',
    pickerPlace(summary.workspaceMatch, place, chinese, query),
    timeLabel(timestamp, locale, now),
    summary.status === 'running' ? (chinese ? '运行中' : 'Running') : '',
    summary.archived ? (chinese ? '已归档' : 'Archived') : '',
    summary.provider,
    summary.identifier,
  ]
    .filter(Boolean)
    .join(' · ');
  const visible = (compactTitle(summary.title, 32, query) + ' ' + description).toLowerCase();
  const missing = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => !visible.includes(word));
  return missing.length ? description + ' · ' + missing.join(' ') : description;
}
