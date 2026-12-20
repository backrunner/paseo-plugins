import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHUNK_BYTES = 64 * 1024;
const MAX_SCAN_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 500;

export interface ClaudeSessionState {
  cwd: string;
  gitBranch: string | null;
  timestamp: string | null;
  mtimeMs: number;
}

interface CachedClaudeRead {
  signature: string;
  state: ClaudeSessionState | null;
}

export class ClaudeTranscriptReader {
  private readonly pathCache = new Map<string, string>();
  private readonly readCache = new Map<string, CachedClaudeRead>();

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > MAX_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }

  async read(params: {
    cwd: string;
    claudeConfigDir?: string;
    sessionId: string;
  }): Promise<ClaudeSessionState | null> {
    const { cwd, claudeConfigDir, sessionId } = params;
    if (!UUID_RE.test(sessionId)) return null;

    const configRoot = claudeConfigDir ? resolve(cwd, claudeConfigDir) : join(homedir(), '.claude');
    const cacheKey = `${configRoot}\0${sessionId}`;
    const filePath = await this.locateTranscript(cwd, configRoot, sessionId, cacheKey);
    if (!filePath) return null;

    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = await stat(filePath);
    } catch {
      this.pathCache.delete(cacheKey);
      this.readCache.delete(cacheKey);
      return null;
    }

    const signature = `${filePath}:${fileStat.size}:${fileStat.mtimeMs}`;
    const cached = this.readCache.get(cacheKey);
    if (cached && cached.signature === signature) {
      return cached.state;
    }

    const state = await scanTranscriptTail(filePath, sessionId, fileStat.size, fileStat.mtimeMs);
    this.setBounded(this.readCache, cacheKey, { signature, state });
    return state;
  }

  private async locateTranscript(
    cwd: string,
    configRoot: string,
    sessionId: string,
    cacheKey: string,
  ): Promise<string | null> {
    const known = this.pathCache.get(cacheKey);
    if (known) return known;

    const projectsDir = join(configRoot, 'projects');
    const targetFile = `${sessionId}.jsonl`;

    const resolvedCwd = await realpath(cwd).catch(() => cwd);
    const normalizedPath =
      process.platform === 'darwin' ? resolvedCwd.normalize('NFC') : resolvedCwd;
    const projectSlug = normalizedPath.replace(/[^a-z0-9]/gi, '-');
    const directPath = join(projectsDir, projectSlug, targetFile);

    if (await fileExists(directPath)) {
      this.setBounded(this.pathCache, cacheKey, directPath);
      return directPath;
    }

    const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => null);
    for (const entry of entries ?? []) {
      if (!entry.isDirectory() || entry.name === projectSlug) continue;
      const candidate = join(projectsDir, entry.name, targetFile);
      if (await fileExists(candidate)) {
        this.setBounded(this.pathCache, cacheKey, candidate);
        return candidate;
      }
    }

    return null;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function scanTranscriptTail(
  filePath: string,
  sessionId: string,
  fileSize: number,
  mtimeMs: number,
): Promise<ClaudeSessionState | null> {
  if (fileSize <= 0) return null;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, 'r');
  } catch {
    return null;
  }

  try {
    let offset = fileSize;
    let scanned = 0;
    let carry = Buffer.alloc(0);

    while (offset > 0 && scanned < MAX_SCAN_BYTES) {
      const readLen = Math.min(offset, CHUNK_BYTES, MAX_SCAN_BYTES - scanned);
      offset -= readLen;
      scanned += readLen;

      const buffer = Buffer.alloc(readLen);
      const { bytesRead } = await handle.read(buffer, 0, readLen, offset);
      if (bytesRead <= 0) break;

      const chunk = bytesRead === readLen ? buffer : buffer.subarray(0, bytesRead);
      let cursor = chunk.length - 1;
      for (
        let nl = chunk.lastIndexOf(0x0a, cursor);
        nl !== -1;
        nl = chunk.lastIndexOf(0x0a, cursor)
      ) {
        const slice = chunk.subarray(nl + 1, cursor + 1);
        const line = (carry.length > 0 ? Buffer.concat([slice, carry]) : slice).toString('utf8');
        carry = Buffer.alloc(0);
        const parsed = parseClaudeLine(line, sessionId, mtimeMs);
        if (parsed) return parsed;
        cursor = nl - 1;
        if (cursor < 0) break;
      }

      const head = chunk.subarray(0, cursor + 1);
      carry = carry.length > 0 ? Buffer.concat([head, carry]) : Buffer.from(head);
    }

    if (offset === 0 && carry.length > 0) {
      return parseClaudeLine(carry.toString('utf8'), sessionId, mtimeMs);
    }
    return null;
  } finally {
    await handle.close();
  }
}

function parseClaudeLine(
  rawLine: string,
  sessionId: string,
  mtimeMs: number,
): ClaudeSessionState | null {
  const line = rawLine.trim();
  if (!line || !line.includes('"cwd"')) return null;
  let decoded: Record<string, unknown>;
  try {
    decoded = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (decoded.sessionId !== sessionId || decoded.isSidechain === true) return null;
  if (typeof decoded.cwd !== 'string' || decoded.cwd.length === 0) return null;
  const rawBranch = typeof decoded.gitBranch === 'string' ? decoded.gitBranch.trim() : '';
  const gitBranch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : null;
  const timestamp = typeof decoded.timestamp === 'string' ? decoded.timestamp : null;
  return {
    cwd: decoded.cwd,
    gitBranch,
    timestamp,
    mtimeMs,
  };
}
