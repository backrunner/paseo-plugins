import { classifyError, quotaState, type QuotaReport } from '../shared/policy';
import type { Bridge } from './bridge';

export const USAGE_INTERVAL = 5000;
export const USAGE_TTL = 60_000;

interface CacheEntry {
  key: string;
  at: number;
  reports: QuotaReport[];
  error?: 'quota-auth' | 'quota-check-failed';
}

export interface Notifier {
  notify(input: {
    title: string;
    body: string;
    key?: string;
    open?:
      | { type: 'agent'; agentId: string }
      | { type: 'workspace'; workspaceId: string }
      | { type: 'screen'; screenId: string; params?: Record<string, string> };
    data?: Record<string, string>;
  }): void;
}

type UsageCheckResult =
  | { kind: 'rate-limited' }
  | { kind: 'error'; reason: 'quota-auth' | 'quota-check-failed' }
  | {
      kind: 'evaluated';
      result: ReturnType<typeof quotaState>;
      fetchedAtMax: number;
    };

export class UsageMonitor {
  private cache = new Map<string, CacheEntry>();
  private lastAttempt = -Infinity;

  constructor(
    private readonly bridge: Pick<Bridge, 'usage'>,
    private readonly now: () => number,
  ) {}

  get(agentId: string) {
    return this.cache.get(agentId);
  }

  clearAgent(agentId: string): void {
    this.cache.delete(agentId);
  }

  async check({
    agentId,
    providerKey,
    minFetchedAt,
    requiredWindows,
    force = false,
  }: {
    agentId: string;
    providerKey: string;
    minFetchedAt: number;
    requiredWindows: string[];
    force?: boolean;
  }): Promise<UsageCheckResult> {
    let cached = this.cache.get(agentId);
    const stale =
      force ||
      !cached ||
      cached.key !== providerKey ||
      this.now() - cached.at >= USAGE_TTL ||
      cached.at < minFetchedAt;

    if (stale) {
      if (this.now() - this.lastAttempt < USAGE_INTERVAL) {
        return { kind: 'rate-limited' };
      }
      this.lastAttempt = this.now();
      // Record the attempt before awaiting so failures never cause a rapid polling loop.
      cached = { key: providerKey, at: this.now(), reports: [] };
      this.cache.set(agentId, cached);
      try {
        cached.reports = await this.bridge.usage(agentId);
      } catch (error) {
        const reason =
          error instanceof Error && classifyError(error.message) === 'auth'
            ? 'quota-auth'
            : 'quota-check-failed';
        cached.error = reason;
        return { kind: 'error', reason };
      } finally {
        // The daemon can timestamp a quota report after this request started.
        cached.at = this.now();
      }
    }

    const active = cached!;
    if (active.error) {
      return { kind: 'error', reason: active.error };
    }
    const fresh = active.reports.some((r) => r.fetchedAt < minFetchedAt) ? [] : active.reports;
    const result = quotaState(fresh, this.now(), requiredWindows);
    const fetchedAtMax = active.reports.length
      ? Math.max(0, ...active.reports.map((r) => r.fetchedAt))
      : 0;

    return { kind: 'evaluated', result, fetchedAtMax };
  }
}
