import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { VisualFormat } from '../shared/contracts';

export interface StoredVisual {
  visualId: string;
  format: VisualFormat;
  title?: string;
  content: string;
  renderedHtml?: string;
  createdAt: number;
}

const MAX_MEMORY_ENTRIES = 128;

function defaultStoreDir(): string {
  return path.join(os.homedir(), '.paseo', 'plugin-data', 'ai-visuals');
}

function safeId(visualId: string): string | null {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(visualId)) return null;
  return visualId;
}

export class VisualStore {
  private readonly dir: string | null;
  private readonly memory = new Map<string, StoredVisual>();

  constructor(options: { dir?: string | null } = {}) {
    this.dir = options.dir === undefined ? defaultStoreDir() : options.dir;
  }

  private remember(entry: StoredVisual): void {
    this.memory.delete(entry.visualId);
    this.memory.set(entry.visualId, entry);
    while (this.memory.size > MAX_MEMORY_ENTRIES) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }
  }

  async put(entry: StoredVisual): Promise<void> {
    const id = safeId(entry.visualId);
    if (!id) throw new Error('Invalid visualId');
    this.remember(entry);
    if (!this.dir) return;

    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const filePath = path.join(this.dir, `${id}.json`);
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmpPath, JSON.stringify(entry), { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, filePath);
    } catch {
      // Best-effort disk persistence; memory cache remains authoritative for this session.
    }
  }

  async get(visualId: string): Promise<StoredVisual | null> {
    const id = safeId(visualId);
    if (!id) return null;
    const cached = this.memory.get(id);
    if (cached) {
      this.remember(cached);
      return cached;
    }
    if (!this.dir) return null;

    try {
      const filePath = path.join(this.dir, `${id}.json`);
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as StoredVisual;
      if (!parsed || parsed.visualId !== id || typeof parsed.content !== 'string') return null;
      this.remember(parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  async remove(visualId: string): Promise<void> {
    const id = safeId(visualId);
    if (!id) return;
    this.memory.delete(id);
    if (!this.dir) return;
    try {
      await unlink(path.join(this.dir, `${id}.json`));
    } catch {
      // Ignore missing files.
    }
  }
}
