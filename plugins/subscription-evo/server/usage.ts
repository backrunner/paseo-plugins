import { classifyError, quotaState, type QuotaReport } from '../shared/policy';
import { QuotaLookupError, type Bridge } from './bridge';

export const USAGE_INTERVAL = 5000;
export const USAGE_TTL = 60_000;

type LookupFailure =
  | QuotaLookupError['reason']
  | 'quota-auth'
  | 'quota-check-failed'
  | 'quota-network';

interface CacheEntry {
  jobId: string;
  key: string;
  at: number;
  reports: QuotaReport[];
  error?: LookupFailure;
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
  | { kind: 'error'; reason: LookupFailure }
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
    jobId,
    agentId,
    providerKey,
    closedReportId,
    minFetchedAt,
    requiredWindows,
    force = false,
  }: {
    jobId: string;
    agentId: string;
    providerKey: string;
    closedReportId?: string;
    minFetchedAt: number;
    requiredWindows: string[];
    force?: boolean;
  }): Promise<UsageCheckResult> {
    let cached = this.cache.get(agentId);
    // A report read by ID must not establish a binding for another job or
    // mask a different account when the agent becomes live again.
    const key = closedReportId ? JSON.stringify([providerKey, closedReportId]) : providerKey;
    const stale =
      force ||
      !cached ||
      cached.jobId !== jobId ||
      cached.key !== key ||
      this.now() - cached.at >= USAGE_TTL ||
      cached.at < minFetchedAt;

    if (stale) {
      if (this.now() - this.lastAttempt < USAGE_INTERVAL) {
        return { kind: 'rate-limited' };
      }
      this.lastAttempt = this.now();
      // Record the attempt before awaiting so failures never cause a rapid polling loop.
      cached = { jobId, key, at: this.now(), reports: [] };
      this.cache.set(agentId, cached);
      try {
        cached.reports = await this.bridge.usage(agentId, closedReportId);
      } catch (error) {
        const kind = error instanceof Error ? classifyError(error.message) : 'unknown';
        const reason =
          error instanceof QuotaLookupError
            ? error.reason
            : kind === 'auth'
              ? 'quota-auth'
              : kind === 'transient'
                ? 'quota-network'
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
