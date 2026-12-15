import { mkdir, readFile, open, rename, unlink, lstat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pruneTelemetryState } from '../shared/calibration';
import { freshTelemetryState, TelemetryState } from '../shared/usage-model';

const MAX_TELEMETRY_BYTES = 16_000_000;
const DEBOUNCE_MS = 2000;

export class TelemetryStore {
  state: TelemetryState = freshTelemetryState();
  private tail: Promise<unknown> = Promise.resolve();
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private opened = false;

  constructor(
    readonly directory: string,
    private readonly now: () => number = Date.now,
  ) {}

  async open(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700).catch(() => {});
    const path = join(this.directory, 'telemetry.json');
    try {
      const info = await lstat(path);
      if (info.isFile() && !info.isSymbolicLink() && info.size <= MAX_TELEMETRY_BYTES) {
        const raw = JSON.parse(await readFile(path, 'utf8'));
        const parsed = TelemetryState.safeParse(raw);
        if (parsed.success) {
          this.state = parsed.data;
          pruneTelemetryState(this.state, this.now());
        } else {
          this.state = freshTelemetryState(this.now());
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Never fail core queue startup due to telemetry file corruption; start clean.
        this.state = freshTelemetryState(this.now());
      }
    }
    this.opened = true;
    this.closed = false;
  }

  mutate<T>(operation: (state: TelemetryState) => T, options: { immediate?: boolean } = {}): T {
    const result = operation(this.state);
    this.dirty = true;
    if (options.immediate) {
      this.clearTimer();
      void this.flush().catch(() => {});
    } else {
      this.scheduleFlush();
    }
    return result;
  }

  async mutateAndFlush<T>(operation: (state: TelemetryState) => T): Promise<T> {
    const result = operation(this.state);
    this.dirty = true;
    this.clearTimer();
    await this.flush();
    return result;
  }

  private scheduleFlush() {
    if (this.closed || !this.opened || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().catch(() => {});
    }, DEBOUNCE_MS);
    this.flushTimer.unref?.();
  }

  private clearTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  flush(): Promise<void> {
    if (!this.opened) return Promise.resolve();
    const task = this.tail.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      pruneTelemetryState(this.state, this.now());
      this.state.revision += 1;
      let serialized = JSON.stringify(this.state);
      if (Buffer.byteLength(serialized) > MAX_TELEMETRY_BYTES) {
        // Emergency trim of fine-grained events while preserving daily/hourly aggregates
        this.state.recentEvents = this.state.recentEvents.slice(-1500);
        for (const key of Object.keys(this.state.quotaSnapshots)) {
          this.state.quotaSnapshots[key] = this.state.quotaSnapshots[key]!.slice(-40);
        }
        serialized = JSON.stringify(this.state);
      }
      const path = join(this.directory, 'telemetry.json');
      const temporary = join(this.directory, `telemetry.${randomUUID()}.tmp`);
      try {
        const file = await open(temporary, 'wx', 0o600);
        try {
          await file.writeFile(serialized);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, path);
      } catch {
        // Re-mark dirty so next flush retries; never crash host or stop queue engine.
        this.dirty = true;
      } finally {
        await unlink(temporary).catch(() => {});
      }
    });
    this.tail = task.catch(() => {});
    return task;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.flush().catch(() => {});
    await this.tail.catch(() => {});
  }
}
