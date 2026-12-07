import type { PluginAttachmentItem, RpcOutput } from '@getpaseo/plugin';
import type { searchSessions, SessionSummary } from '../shared/contracts';

type Item = RpcOutput<typeof searchSessions>['items'][number];

function charUnits(ch: string): number {
  return /[\p{Mark}\u200d\ufe0f]/u.test(ch)
    ? 0
    : /[MW@#%]/.test(ch)
      ? 1.5
      : ch.codePointAt(0)! > 255
        ? 2
        : 1;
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
  const clean = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(clean);
  if (measureWidth(chars) <= budget) return clean;

  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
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

export function resolveLocale(language: string): string {
  try {
    new Intl.DateTimeFormat(language);
    return language;
  } catch {
    return 'en';
  }
}

export function directoryName(cwd: string): string {
  const directory = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  return directory.split('/').at(-1) || '/';
}

export function timeLabel(timestamp: string, language: string, now = Date.now()): string {
  const locale = resolveLocale(language);
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  const elapsed = Math.max(0, now - date.getTime());
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
  if (elapsed < 60_000) return locale.startsWith('zh') ? '刚刚' : 'Just now';
  if (elapsed < 3_600_000) return relative.format(-Math.floor(elapsed / 60_000), 'minute');
  if (elapsed < 86_400_000) return relative.format(-Math.floor(elapsed / 3_600_000), 'hour');
  if (elapsed < 7 * 86_400_000) return relative.format(-Math.floor(elapsed / 86_400_000), 'day');
  return new Intl.DateTimeFormat(locale, {
    month: 'numeric',
    day: 'numeric',
    ...(date.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' as const } : {}),
  }).format(date);
}

export function extractAttachedAgentId(
  item: Pick<PluginAttachmentItem, 'id' | 'url'>,
): string | null {
  const urlMatch = item.url.match(/\/agent\/([^/?#]+)$/);
  if (urlMatch?.[1]) {
    try {
      return decodeURIComponent(urlMatch[1]);
    } catch {
      return urlMatch[1];
    }
  }
  const colon = item.id.indexOf(':');
  return colon > 0 ? item.id.slice(0, colon) : item.id || null;
}

export function presentSession(item: Item, language: string, now = Date.now(), query = ''): Item {
  const locale = resolveLocale(language);
  const chinese = locale.startsWith('zh');
  const rawTitle = item.title || (chinese ? '未命名会话' : 'Untitled conversation');
  const title = compactTitle(rawTitle, 26, query);
  if (!item.details) return { ...item, title };
  const project = item.details.workspaceName?.trim() || directoryName(item.details.cwd);
  const parts: string[] = [compactTitle(project, 20, query)];

  // Keep provider / parent-path context visible when the user specifically searched for it,
  // so Paseo's native attachment Combobox never drops a server-matched item during local filtering.
  const qWords = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (qWords.length > 0) {
    const visibleSoFar = `${item.identifier} ${title} ${parts.join(' ')}`.toLocaleLowerCase();
    const provider = item.details.provider ?? '';
    if (
      provider &&
      qWords.some((w) => !visibleSoFar.includes(w) && provider.toLocaleLowerCase().includes(w))
    ) {
      parts.push(provider);
    }
    const normalizedCwd = item.details.cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    const cwdParts = normalizedCwd.split('/').filter(Boolean);
    for (const seg of cwdParts.slice(0, -1).reverse()) {
      const segLow = seg.toLocaleLowerCase();
      if (qWords.some((w) => !visibleSoFar.includes(w) && segLow.includes(w))) {
        parts.unshift(compactTitle(seg, 16, query));
        break;
      }
    }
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
): string {
  const locale = resolveLocale(language);
  const chinese = locale.startsWith('zh');
  const place = summary.workspaceName?.trim() || directoryName(summary.cwd);
  const timestamp = summary.lastUserMessageAt || summary.updatedAt;
  return [
    compactTitle(place, 20),
    summary.provider,
    timeLabel(timestamp, locale, now),
    summary.status === 'running' ? (chinese ? '运行中' : 'Running') : '',
    summary.archived ? (chinese ? '已归档' : 'Archived') : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
