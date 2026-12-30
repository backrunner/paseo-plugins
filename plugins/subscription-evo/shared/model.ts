import { z } from 'zod';

export const Delay = z
  .object({ min: z.number().int().min(0).max(1440), max: z.number().int().min(0).max(1440) })
  .refine((x) => x.max >= x.min, 'Invalid delay range');
export const Trigger = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('idle') }),
  z.object({ kind: z.literal('at'), at: z.number().finite().nonnegative() }),
  z.object({ kind: z.literal('quota'), delay: Delay }),
]);
export const Policy = z.object({
  automatic: z.boolean().default(false),
  paused: z.boolean().default(false),
  nativeGoalOff: z.boolean().default(false),
  retry: z.boolean().default(false),
  quotaResume: z.boolean().default(false),
  continueText: z.string().trim().min(1).max(4000).default('continue'),
  delay: Delay.default({ min: 2, max: 5 }),
  maxRetries: z.number().int().min(1).max(10).default(5),
  retryCount: z.number().int().nonnegative().default(0),
  observedUserAt: z.string().nullable().default(null),
  providerKey: z.string().default(''),
  notice: z.string().default(''),
});
export const MAX_RECOVERY_ATTEMPTS = 3;
const recoveryAttempts = z.number().int().nonnegative().optional();
export const Job = z.object({
  id: z.string(),
  requestId: z.string(),
  agentId: z.string(),
  text: z.string().min(1).max(16000),
  trigger: Trigger,
  source: z.enum(['user', 'retry', 'quota']),
  createdAt: z.number(),
  expiresAt: z.number(),
  dueAt: z.number().nullable(),
  status: z.enum(['queued', 'dispatching', 'sent', 'unknown', 'canceled', 'expired']),
  // Earlier clients can leave a message held or delegate delivery to the session policy.
  paused: z.boolean().default(false),
  manual: z.boolean().default(false),
  deliveryRequested: z.boolean().default(false),
  lastEdit: z.object({ id: z.string(), signature: z.string() }).nullable().default(null),
  revision: z.number().int(),
  wait: z.string(),
  messageId: z.string(),
  frozenText: z.string().nullable(),
  // For an unknown send, only an identified transport failure permits a retry.
  // An absent counter means reconcile the receipt without resubmitting.
  recoveryAttempts,
  quotaIds: z.array(z.string()),
  quotaRetryAt: z.number().optional(),
  quotaWindowIds: z.array(z.string()).default([]),
  sawExhausted: z.boolean(),
  sampledDelayMs: z.number().nullable(),
  quotaHold: z.boolean().default(false),
  quotaObservedAt: z.number().nullable().default(null),
});
export const LaunchBaseRef = z.discriminatedUnion('type', [
  z.object({ type: z.literal('branch'), name: z.string().trim().min(1).max(500) }),
  z.object({ type: z.literal('change-request'), number: z.number().int().positive() }),
]);
export type LaunchBaseRef = z.infer<typeof LaunchBaseRef>;

export const LaunchNewWorkspace = z.object({
  projectId: z.string().min(1).max(500),
  projectName: z.string().min(1).max(500),
  rootPath: z.string().min(1).max(4096),
  isolation: z.enum(['local', 'worktree']),
  baseRef: LaunchBaseRef.nullable().default(null),
  branch: z.string().trim().min(1).max(500).nullable().default(null),
  metadata: z.record(z.string(), z.json()).default({}),
});
export type LaunchNewWorkspace = z.infer<typeof LaunchNewWorkspace>;

export const LaunchConfig = z.object({
  provider: z.string().min(1).max(200),
  model: z.string().min(1).max(500).nullable(),
  mode: z.string().min(1).max(200).nullable(),
  thinking: z.string().min(1).max(200).nullable(),
  options: z.record(z.string(), z.json()),
  metadata: z.record(z.string(), z.json()).optional(),
});
export const LaunchDetails = z.object({
  text: z.string().trim().min(1).max(16000),
  at: z.number().int().nonnegative().max(8_640_000_000_000_000),
});
const LaunchInputExisting = LaunchDetails.extend({
  requestId: z.string().min(1).max(200),
  workspaceId: z.string().min(1).max(500),
  directory: z.string().min(1).max(4096),
  config: LaunchConfig,
}).strict();
const LaunchInputNewWorkspace = LaunchDetails.extend({
  requestId: z.string().min(1).max(200),
  newWorkspace: LaunchNewWorkspace,
  config: LaunchConfig,
}).strict();
export const LaunchInput = z.union([LaunchInputExisting, LaunchInputNewWorkspace]);
export const LaunchStatus = z.enum([
  'scheduled',
  'paused',
  'starting',
  'started',
  'unknown',
  'canceled',
]);
export const Launch = LaunchDetails.extend({
  requestId: z.string().min(1).max(200),
  workspaceId: z.string().min(1).max(500),
  directory: z.string().min(1).max(4096),
  config: LaunchConfig,
  newWorkspace: LaunchNewWorkspace.optional(),
  id: z.uuid(),
  agentId: z.uuid(),
  serverId: z.string(),
  workspaceName: z.string(),
  revision: z.number().int().nonnegative(),
  status: LaunchStatus,
  problem: z.enum(['workspace', 'connection', 'unconfirmed', 'permission']).nullable(),
  receipt: z.string(),
  recoveryAttempts,
  originalAt: z.number().int().nonnegative().optional(),
  startedAt: z.number().int().nonnegative().optional(),
  canceledAt: z.number().int().nonnegative().optional(),
  archivedAt: z.number().int().nonnegative().nullable().optional(),
});
export const LaunchSummary = Launch.pick({
  id: true,
  requestId: true,
  serverId: true,
  agentId: true,
  workspaceId: true,
  workspaceName: true,
  newWorkspace: true,
  at: true,
  startedAt: true,
  canceledAt: true,
  archivedAt: true,
  revision: true,
  status: true,
  problem: true,
  recoveryAttempts: true,
}).extend({
  preview: z.string(),
  sessionArchived: z.boolean().optional(),
});
export const State = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  jobs: z.array(Job).max(500),
  launches: z.array(Launch).max(500).default([]),
  retiredLaunchRequests: z.record(z.string(), z.number().int().nonnegative()).optional(),
  policies: z.record(z.string(), Policy),
  events: z.array(z.string()).max(300),
});
export type State = z.infer<typeof State>;
export type Job = z.infer<typeof Job>;
export type Launch = z.infer<typeof Launch>;
export type LaunchSummary = z.infer<typeof LaunchSummary>;
export const launchRetriesStopped = (
  launch: Pick<Launch, 'status' | 'problem' | 'recoveryAttempts'>,
) =>
  launch.status === 'unknown' &&
  (launch.problem === 'permission' || (launch.recoveryAttempts ?? 0) >= MAX_RECOVERY_ATTEMPTS);
export type Policy = z.infer<typeof Policy>;
export type Trigger = z.infer<typeof Trigger>;
export const freshState = (): State => ({
  version: 1,
  revision: 0,
  jobs: [],
  launches: [],
  policies: {},
  events: [],
});
export const freshPolicy = (): Policy => Policy.parse({});
export const queued = (job: Job) => job.status === 'queued';
export const timedMessage = (job: Job) => job.source === 'user' && job.trigger.kind === 'at';

export function migrateLegacyStateInput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.jobs)) return raw;
  const hasLegacyGoalJobs = record.jobs.some((job) =>
    Boolean(job && typeof job === 'object' && (job as { source?: unknown }).source === 'goal'),
  );
  if (!hasLegacyGoalJobs) return raw;
  return {
    ...record,
    jobs: record.jobs.filter(
      (job) => !(job && typeof job === 'object' && (job as { source?: unknown }).source === 'goal'),
    ),
  };
}
