import { mkdir, readFile, open, rename, unlink, lstat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  MAX_INFLIGHT_HOLD_MS,
  migrateCalibrationState,
  pruneRecentEventsFairly,
  pruneTelemetryState,
} from '../shared/calibration';
import {
  CURRENT_CALIBRATION_VERSION,
  freshTelemetryState,
  TelemetryState,
} from '../shared/usage-model';

const MAX_TELEMETRY_BYTES = 16_000_000;
const DEBOUNCE_MS = 2000;

export class TelemetryStore {
  state: TelemetryState = freshTelemetryState();
  private tail: Promise<unknown> = Promise.resolve();
  private dirty = false;
  private duringSave: Array<(state: TelemetryState) => unknown> | null = null;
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
          const prevVersion = this.state.calibrationVersion ?? 1;
          const needsMigration = prevVersion !== CURRENT_CALIBRATION_VERSION;
          if (needsMigration) {
            // For v2 -> v3 upgrades, keep snapshots within the last MAX_INFLIGHT_HOLD_MS
            // unsettled during offline open() so TelemetryCollector can settle them with exact
            // live in-flight turn knowledge as soon as observeAgents connects.
            migrateCalibrationState(
              this.state,
              this.now(),
              randomUUID,
              prevVersion === 2 ? { replayCutoffTs: this.now() - MAX_INFLIGHT_HOLD_MS } : undefined,
            );
            this.dirty = true;
          }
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
    if (this.dirty) {
      this.scheduleFlush();
    }
  }

  mutate<T>(operation: (state: TelemetryState) => T, options: { immediate?: boolean } = {}): T {
    const result = operation(this.state);
    this.duringSave?.push(operation);
    this.dirty = true;
    if (options.immediate) {
      this.clearTimer();
      void this.flush().catch(() => {});
    } else {
      this.scheduleFlush();
    }
    return result;
  }

  mutateAndFlush<T>(operation: (state: TelemetryState) => T): Promise<T> {
    const task = this.tail.then(async () => {
      if (!this.opened || this.closed) throw new Error('Telemetry storage closed');
      const previous = this.state;
      const wasDirty = this.dirty;
      const next = structuredClone(previous);
      const result = operation(next);
      this.clearTimer();
      this.state = next;
      this.dirty = false;
      this.duringSave = [];
      try {
        await this.persist();
        return result;
      } catch (error) {
        // A failed explicit action must not be reported or retried as a success.
        // Preserve live usage events that arrived while the write was in flight.
        this.state = previous;
        for (const apply of this.duringSave) apply(previous);
        this.dirty = wasDirty || this.duringSave.length > 0;
        if (this.dirty) this.scheduleFlush();
        throw error;
      } finally {
        this.duringSave = null;
      }
    });
    this.tail = task.then(
      () => {},
      () => {},
    );
    return task;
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
      try {
        await this.persist();
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    });
    this.tail = task.catch(() => {});
    return task;
  }

  private async persist() {
    pruneTelemetryState(this.state, this.now());
    this.state.revision += 1;
    let serialized = JSON.stringify(this.state);
    if (Buffer.byteLength(serialized) > MAX_TELEMETRY_BYTES) {
      // Emergency trim of fine-grained events while preserving daily/hourly aggregates
      this.state.recentEvents = pruneRecentEventsFairly(this.state.recentEvents, 1500);
      for (const key of Object.keys(this.state.quotaSnapshots)) {
        this.state.quotaSnapshots[key] = this.state.quotaSnapshots[key]!.slice(-40);
      }
      serialized = JSON.stringify(this.state);
    }
    if (Buffer.byteLength(serialized) > MAX_TELEMETRY_BYTES)
      throw new Error('Telemetry storage limit reached');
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
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.flush().catch(() => {});
    await this.tail.catch(() => {});
  }
}
