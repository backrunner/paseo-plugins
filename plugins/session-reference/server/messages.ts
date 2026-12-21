import type { PaseoApi } from '@getpaseo/client';
import type { SubscriptionEvent } from '@getpaseo/plugin';
import type { messageSearch, PreviewExcerpt, SessionSummary } from '../shared/contracts';
import { checkAborted, messagePage, type Entry } from './history';

export const RECENT_SESSIONS = 12;

function matchingExcerpt(entry: Entry, words: string[]): PreviewExcerpt | undefined {
  const { item } = entry;
  if (item.type !== 'user_message' && item.type !== 'assistant_message') return;
  if (typeof item.text !== 'string') return;
  const text = item.text.replace(/\s+/g, ' ').trim();
  const lower = text.toLowerCase();
  if (!words.every((word) => lower.includes(word))) return;
  const index = lower.indexOf(words[0]!);
  let start = Math.max(0, index - 36);
  let end = Math.min(text.length, index + words[0]!.length + 90);
  if (/[\uDC00-\uDFFF]/.test(text[start] ?? '')) start--;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end--;
  return {
    seq: entry.seqStart,
    type: item.type,
    timestamp: entry.timestamp,
    text: (start ? '…' : '') + text.slice(start, end),
    truncated: end < text.length,
  };
}

type Progress = SubscriptionEvent<NonNullable<typeof messageSearch>>;

// The SDK exposes projected pages to plugins. Stream only one short hit per
// conversation, never the pages themselves. Stop scheduling reads on dismissal.
export async function scanMessages(
  paseo: PaseoApi,
  sessions: SessionSummary[],
  query: string,
  deep: boolean,
  signal: AbortSignal,
  push: (event: Progress) => Promise<void>,
) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return;
  const total = sessions.length;
  const limit = deep ? total : Math.min(total, RECENT_SESSIONS);
  let more = total > limit;
  let failed = 0;
  let scanned = 0;
  let lastUpdate = 0;
  const search = async (session: SessionSummary) => {
    const handle = paseo.agents.ref(session.agentId);
    let cursor;
    do {
      const page = await messagePage(handle, session.agentId, signal, cursor);
      for (const entry of page.entries) {
        const match = matchingExcerpt(entry, words);
        if (match) return { ...session, match };
      }
      cursor = page.next;
      if (!deep && cursor) more = true;
    } while (cursor && deep);
  };

  // Small batches keep the number of simultaneous history readers bounded.
  do {
    checkAborted(signal);
    const batch = sessions.slice(scanned, Math.min(scanned + 3, limit));
    const results = await Promise.allSettled(batch.map(search));
    checkAborted(signal);
    const items: SessionSummary[] = [];
    for (const result of results) {
      if (result.status === 'rejected') failed++;
      else if (result.value) items.push(result.value);
    }
    scanned += batch.length;
    const done = scanned === limit;
    if (items.length || done || Date.now() - lastUpdate >= 250) {
      await push({ items, scanned, total, failed, more, done });
      lastUpdate = Date.now();
    }
  } while (scanned < limit);
}
