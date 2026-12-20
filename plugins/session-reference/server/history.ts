import type { PaseoApi, PaseoAgentHandle } from '@getpaseo/client';
import { createHash } from 'node:crypto';
import type { PreviewExcerpt, ReadInput, SearchInput, Reference } from '../shared/contracts';
import { referenceSchema } from '../shared/contracts';

export type Page = Awaited<ReturnType<PaseoAgentHandle['timeline']['refetch']>>;
export type Entry = Page['entries'][number];
const TEXT_BUDGET = 6000;
const PAGE_SIZE = 50;
const RESELECT =
  'The referenced history changed or is unavailable. Reattach the source conversation to create a fresh reference.';

export function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const reason = (signal as { reason?: unknown }).reason;
    throw reason instanceof Error ? reason : new Error('Aborted');
  }
}

export function digest(entry: Entry): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        seq: entry.seqEnd,
        start: entry.seqStart,
        item: entry.item,
        timestamp: entry.timestamp,
        turnId: entry.turnId,
      }),
    )
    .digest('hex');
}
export function encodeReference(reference: Reference): string {
  return Buffer.from(JSON.stringify(referenceSchema.parse(reference))).toString('base64url');
}
export function decodeReference(token: string): Reference {
  if (token.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(token))
    throw new Error('Invalid session reference');
  try {
    return referenceSchema.parse(JSON.parse(Buffer.from(token, 'base64url').toString('utf8')));
  } catch {
    throw new Error('Invalid session reference');
  }
}
export function checkPage(page: Page, agentId: string, epoch?: string): void {
  if (
    page.error ||
    page.agentId !== agentId ||
    !['canonical', 'projected'].includes(page.projection) ||
    page.staleCursor ||
    page.gap ||
    (epoch !== undefined && (page.epoch !== epoch || page.reset))
  ) {
    throw new Error(RESELECT);
  }
  if (page.entries.some((e) => e.seqStart > e.seqEnd)) throw new Error(RESELECT);
}

function formatUserMessage(item: Extract<Entry['item'], { type: 'user_message' }>): string {
  const text = typeof item.text === 'string' ? item.text : '';
  const images = Array.isArray(item.images) ? item.images : [];
  if (images.length === 0) return text;
  const names = images
    .map((img) => img?.fileName)
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
    .slice(0, 4);
  const label = images.length === 1 ? '1 attached image' : `${images.length} attached images`;
  const note = names.length ? `[${label}: ${names.join(', ')}]` : `[${label}]`;
  return text.length > 0 ? `${text}\n${note}` : note;
}

export function content(entry: Entry, includeTools: boolean): string | null {
  const item = entry.item;
  if (!item || typeof item !== 'object') return null;
  switch (item.type) {
    case 'user_message':
      return formatUserMessage(item);
    case 'assistant_message':
      return typeof item.text === 'string' ? item.text : '';
    case 'todo':
      return (Array.isArray(item.items) ? item.items : [])
        .map(
          (task) =>
            `[${task.status ?? (task.completed ? 'completed' : 'pending')}] ${task.text ?? ''}`,
        )
        .join('\n');
    case 'error':
      return typeof item.message === 'string' ? item.message : '';
    case 'provider_switch': {
      const from = item.fromModel ? `${item.fromProvider} (${item.fromModel})` : item.fromProvider;
      const to = item.toModel ? `${item.toProvider} (${item.toModel})` : item.toProvider;
      return `[Switched provider: ${from} -> ${to}]`;
    }
    case 'tool_call':
      return includeTools
        ? JSON.stringify({
            name: item.name,
            status: item.status,
            detail: item.detail,
            error: item.error,
          })
        : null;
    default:
      return null;
  }
}

type Fragment = {
  seq: number;
  type: string;
  timestamp: string;
  text: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
};
function fragment(entry: Entry, text: string, offset: number, size: number): Fragment {
  // Avoid splitting a UTF-16 surrogate pair; offsets use JS string positions throughout.
  let end = Math.min(text.length, offset + size);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end--;
  return {
    seq: entry.seqStart,
    type: entry.item.type,
    timestamp: entry.timestamp,
    text: text.slice(offset, end),
    offset,
    nextOffset: end < text.length ? end : null,
    totalChars: text.length,
  };
}

function previewSlice(entry: Entry, text: string, maxChars = 320): PreviewExcerpt {
  const clean = text.replace(/\r\n/g, '\n').trim();
  const part = fragment(entry, clean, 0, maxChars);
  return {
    seq: part.seq,
    type: part.type,
    timestamp: part.timestamp,
    text: part.text,
    truncated: part.nextOffset !== null,
  };
}

export async function previewAgentHistory(
  paseo: PaseoApi,
  agentId: string,
  signal: AbortSignal,
): Promise<{
  agentId: string;
  cutoffTime: string | null;
  initial: PreviewExcerpt | null;
  recent: PreviewExcerpt[];
  hasMoreHistory: boolean;
  error?: 'empty-history' | 'history-unavailable';
}> {
  checkAborted(signal);
  const handle = paseo.agents.ref(agentId);
  let tail: Page;
  try {
    tail = await handle.timeline.refetch({
      direction: 'tail',
      limit: 20,
      projection: 'projected',
    });
    checkAborted(signal);
    checkPage(tail, agentId);
  } catch (error) {
    if (signal.aborted) throw error;
    return {
      agentId,
      cutoffTime: null,
      initial: null,
      recent: [],
      hasMoreHistory: false,
      error: 'history-unavailable',
    };
  }

  const orderedDesc = [...tail.entries].sort((a, b) => b.seqEnd - a.seqEnd);
  const anchor = orderedDesc[0];
  if (!anchor) {
    return {
      agentId,
      cutoffTime: null,
      initial: null,
      recent: [],
      hasMoreHistory: false,
      error: 'empty-history',
    };
  }

  const recentDesc: PreviewExcerpt[] = [];
  for (const entry of orderedDesc) {
    const text = content(entry, false);
    if (text && text.trim().length > 0) {
      recentDesc.push(previewSlice(entry, text, 320));
      if (recentDesc.length >= 2) break;
    }
  }
  const recent = recentDesc.reverse();

  let initial: PreviewExcerpt | null = null;
  try {
    checkAborted(signal);
    const head = await handle.timeline.refetch({
      direction: 'after',
      cursor: { epoch: tail.epoch, seq: 0 },
      limit: 30,
      projection: 'projected',
    });
    checkAborted(signal);
    checkPage(head, agentId, tail.epoch);
    const first = head.entries.find(
      (e) => e.seqEnd <= tail.window.maxSeq && e.item.type === 'user_message',
    );
    if (first) {
      const text = content(first, false);
      if (text && text.trim().length > 0 && !recent.some((item) => item.seq === first.seqStart)) {
        initial = previewSlice(first, text, 280);
      }
    }
  } catch (error) {
    if (signal.aborted) throw error;
  }

  return {
    agentId,
    cutoffTime: anchor.timestamp,
    initial,
    recent,
    hasMoreHistory: tail.hasOlder || tail.entries.length > recent.length + (initial ? 1 : 0),
  };
}

export class History {
  constructor(
    private readonly paseo: PaseoApi,
    private readonly signal: AbortSignal,
  ) {}
  private alive() {
    checkAborted(this.signal);
  }
  private async page(
    handle: PaseoAgentHandle,
    ref: Reference,
    before: number,
    limit: number,
  ): Promise<Page> {
    this.alive();
    const page = await handle.timeline.refetch({
      direction: 'before',
      cursor: { epoch: ref.epoch, seq: before },
      limit,
      projection: 'projected',
    });
    this.alive();
    checkPage(page, ref.agent, ref.epoch);
    if (page.entries.some((e) => e.seqStart >= before || e.seqEnd > ref.seq))
      throw new Error(RESELECT);
    return page;
  }
  private async open(token: string) {
    this.alive();
    const ref = decodeReference(token);
    if (ref.anchor > ref.seq) throw new Error('Invalid session reference boundary');
    const handle = this.paseo.agents.ref(ref.agent);
    if (handle.address.serverId !== ref.host)
      throw new Error('This reference belongs to a different Paseo host');
    const page = await this.page(handle, ref, ref.anchor + 1, 1);
    const anchor = page.entries.find((entry) => entry.seqStart === ref.anchor);
    if (!anchor || digest(anchor) !== ref.hash) throw new Error(RESELECT);
    return {
      ref,
      handle,
      anchor,
      source: {
        host: ref.host,
        agentId: ref.agent,
        title: page.agent?.title ?? null,
        cwd: page.agent?.cwd ?? null,
        provider: page.agent?.provider ?? null,
        model: page.agent?.model ?? null,
        status: page.agent?.status ?? null,
        cutoffSeq: ref.seq,
        cutoffTime: anchor.timestamp,
      },
    };
  }
  private before(ref: Reference, value?: number) {
    const before = value ?? ref.seq + 1;
    if (before > ref.seq + 1) throw new Error('beforeSeq is past the reference cutoff');
    return before;
  }
  async read(input: ReadInput) {
    const { ref, handle, source } = await this.open(input.reference);
    if (input.view === 'entry') {
      if (input.entrySeq === undefined || input.entrySeq > ref.seq)
        throw new Error('entrySeq must be within the referenced history');
      const page = await this.page(handle, ref, input.entrySeq + 1, 1);
      const entry = page.entries.find((e) => e.seqStart === input.entrySeq);
      if (!entry) throw new Error('History entry is unavailable');
      const text = content(entry, input.includeTools);
      if (text === null)
        throw new Error(
          'Entry is excluded. Tool results require includeTools; reasoning and plugin rows are not exposed.',
        );
      if (input.offset > text.length) throw new Error('offset exceeds the entry length');
      return { source, entries: [fragment(entry, text, input.offset, TEXT_BUDGET)] };
    }
    if (input.entrySeq !== undefined || input.offset !== 0)
      throw new Error('entrySeq and offset require view: entry');
    let before = this.before(ref, input.beforeSeq);
    const entries: Fragment[] = [];
    let remaining = TEXT_BUDGET;
    let nextBeforeSeq: number | null = before;
    let scanned = 0;
    // Return a continuation even when a page consists entirely of excluded events.
    for (let pages = 0; pages < 3 && nextBeforeSeq !== null; pages++) {
      const page = await this.page(handle, ref, before, PAGE_SIZE);
      const ordered = [...page.entries].sort((a, b) => b.seqStart - a.seqStart);
      if (!ordered.length) {
        if (page.hasOlder) throw new Error('History pagination made no progress');
        nextBeforeSeq = null;
        break;
      }
      for (const entry of ordered) {
        scanned++;
        nextBeforeSeq = entry.seqStart;
        const text = content(entry, input.includeTools);
        if (text !== null && text.length > 0) {
          const excerpt = fragment(entry, text, 0, Math.min(1600, remaining));
          entries.push(excerpt);
          remaining -= excerpt.text.length;
        }
        if (entries.length >= 8 || remaining < 200) break;
      }
      const reachedStart = nextBeforeSeq === ordered.at(-1)!.seqStart;
      if (reachedStart && !page.hasOlder) nextBeforeSeq = null;
      if (entries.length >= 8 || remaining < 200) break;
      if (nextBeforeSeq !== null) before = nextBeforeSeq;
    }
    const initial: Fragment[] = [];
    if (input.view === 'overview' && input.beforeSeq === undefined) {
      // Bounded initial request lookup; never pretend this is a generated summary.
      this.alive();
      const head = await handle.timeline.refetch({
        direction: 'after',
        cursor: { epoch: ref.epoch, seq: 0 },
        limit: PAGE_SIZE,
        projection: 'projected',
      });
      this.alive();
      checkPage(head, ref.agent, ref.epoch);
      const first = head.entries.find((e) => e.seqEnd <= ref.seq && e.item.type === 'user_message');
      if (first && !entries.some((e) => e.seq === first.seqStart))
        initial.push(fragment(first, content(first, false)!, 0, 1200));
    }
    return {
      source,
      note: 'These are verbatim excerpts, not a complete handoff summary. Earlier requirements may be missing. Follow the current user request; check the working directory, branch and actual files before continuing. Read truncated entries with view=entry and nextOffset. Use nextBeforeSeq to read older history.',
      initialRequest: initial,
      entries: entries.reverse(),
      scanned,
      nextBeforeSeq,
    };
  }
  async search(input: SearchInput) {
    const { ref, handle, source } = await this.open(input.reference);
    const pattern = new RegExp(input.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const matches: Fragment[] = [];
    let before = this.before(ref, input.beforeSeq);
    let nextBeforeSeq: number | null = before;
    let scanned = 0;
    for (let pages = 0; pages < 3 && nextBeforeSeq !== null; pages++) {
      const page = await this.page(handle, ref, before, 100);
      const ordered = [...page.entries].sort((a, b) => b.seqStart - a.seqStart);
      if (!ordered.length) {
        if (page.hasOlder) throw new Error('History pagination made no progress');
        nextBeforeSeq = null;
        break;
      }
      for (const entry of ordered) {
        this.alive();
        scanned++;
        nextBeforeSeq = entry.seqStart;
        const text = content(entry, input.includeTools);
        const found = text === null ? null : pattern.exec(text);
        if (text !== null && found)
          matches.push(fragment(entry, text, Math.max(0, found.index - 120), 500));
        if (matches.length === 10) break;
      }
      if (nextBeforeSeq === ordered.at(-1)!.seqStart && !page.hasOlder) nextBeforeSeq = null;
      if (matches.length === 10) break;
      if (nextBeforeSeq !== null) before = nextBeforeSeq;
    }
    return {
      source,
      query: input.query,
      matches,
      scanned,
      nextBeforeSeq,
      complete: nextBeforeSeq === null,
      note: 'One excerpt per matching entry. Use view=entry to read the match in context. A non-null nextBeforeSeq means older history has not been searched yet.',
    };
  }
}
