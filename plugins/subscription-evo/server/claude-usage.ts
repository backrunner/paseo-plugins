import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { normalizeModelName } from '../shared/pricing';

type Counters = { inputTokens: number; cachedInputTokens: number; outputTokens: number };
export interface ClaudeUsageDetails {
  model: string;
  cacheWriteTokens: number;
  oneHourTokens?: number;
}

const count = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

// Work backwards from the most recent result. Stop as soon as the counters
// match, and never read more than 32 MiB even for a malformed or very long turn.
async function* latestLines(file: FileHandle, size: number) {
  const floor = Math.max(0, size - 32 * 1024 * 1024);
  let suffix = '';
  for (let end = size; end > floor; ) {
    const start = Math.max(floor, end - 256 * 1024);
    const data = Buffer.alloc(end - start);
    const { bytesRead } = await file.read(data, 0, data.length, start);
    if (bytesRead !== data.length) return;
    // Split on byte boundaries. A multibyte character may span two reads.
    const lines = data.toString('latin1').split('\n');
    lines[lines.length - 1] += suffix;
    for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
      if (lines[i]!.includes('"assistant"'))
        yield Buffer.from(lines[i]!, 'latin1').toString('utf8');
    }
    suffix = lines[0]!;
    end = start;
  }
}

// Only a matching suffix of main-loop assistant requests can supplement a
// Paseo result. Claude Code may write several blocks for the same message.
export async function matchClaudeUsage(
  newestFirst: AsyncIterable<string> | Iterable<string>,
  sessionId: string,
  expected: Counters,
  now: number,
): Promise<ClaudeUsageDetails | undefined> {
  const seen = new Set<string>();
  const models = new Set<string>();
  let input = 0,
    read = 0,
    output = 0,
    write = 0,
    hour = 0;
  let knownTtl = true;
  for await (const line of newestFirst) {
    const row = JSON.parse(line);
    if (row?.type !== 'assistant' || row.isSidechain) continue;
    if (row.sessionId !== sessionId) return;
    const m = row.message;
    if (m?.model === '<synthetic>') continue;
    if (typeof m?.id !== 'string' || !m.id) return;
    if (seen.has(m.id)) continue;
    const time = Date.parse(row.timestamp);
    if (!Number.isFinite(time) || time > now + 5000 || (!seen.size && now - time > 120_000)) return;
    seen.add(m.id);
    const u = m.usage;
    if (
      !u ||
      ![
        u.input_tokens,
        u.output_tokens,
        u.cache_read_input_tokens,
        u.cache_creation_input_tokens,
      ].every(count)
    )
      return;
    if (
      typeof m.model !== 'string' ||
      !/^claude-[a-z0-9.-]+(?:\[1m\])?$/i.test(m.model) ||
      m.model.length > 160
    )
      return;
    models.add(normalizeModelName(m.model, 'claude'));
    input += u.input_tokens;
    read += u.cache_read_input_tokens;
    output += u.output_tokens;
    write += u.cache_creation_input_tokens;
    if (u.cache_creation_input_tokens) {
      const ttl = u.cache_creation;
      if (
        count(ttl?.ephemeral_1h_input_tokens) &&
        count(ttl?.ephemeral_5m_input_tokens) &&
        ttl.ephemeral_1h_input_tokens + ttl.ephemeral_5m_input_tokens ===
          u.cache_creation_input_tokens
      ) {
        hour += ttl.ephemeral_1h_input_tokens;
      } else knownTtl = false;
    }
    if (
      input > expected.inputTokens ||
      read > expected.cachedInputTokens ||
      output > expected.outputTokens
    )
      return;
    if (
      input === expected.inputTokens &&
      read === expected.cachedInputTokens &&
      output === expected.outputTokens
    ) {
      // A single reported cost cannot be assigned to any one of several models.
      return {
        model: models.size === 1 ? [...models][0]! : 'mixed',
        cacheWriteTokens: write,
        ...(knownTtl ? { oneHourTokens: hour } : {}),
      };
    }
  }
}

// Explicit opt-in only. Never enumerate projects or follow links. No transcript
// text, request IDs or filenames are returned, persisted or logged.
export async function readClaudeUsage(
  cwd: string | undefined,
  sessionId: string | null,
  expected: Counters,
  now: number,
  home = homedir(),
): Promise<ClaudeUsageDetails | undefined> {
  if (
    !cwd ||
    !isAbsolute(cwd) ||
    !sessionId ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)
  )
    return;
  if (!expected.inputTokens && !expected.cachedInputTokens && !expected.outputTokens) return;
  try {
    const path = join(
      home,
      '.claude',
      'projects',
      cwd.replace(/[^a-zA-Z0-9]/g, '-'),
      sessionId + '.jsonl',
    );
    if ((await realpath(path)) !== path) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return;
      return await matchClaudeUsage(latestLines(file, stat.size), sessionId, expected, now);
    } finally {
      await file.close();
    }
  } catch {
    return;
  }
}
