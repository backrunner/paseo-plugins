import { defineRpc, defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';
import {
  State,
  Trigger,
  Policy,
  Job,
  Launch,
  LaunchSummary,
  LaunchInput,
  LaunchDetails,
} from './model';
import { ModelPriceRule } from './pricing';
import { UsageDashboardOutput, UsagePeriod, UsageSummaryOutput } from './usage-model';

export const ConnectionStatus = z.enum([
  'unconfigured',
  'connecting',
  'connected',
  'reconnecting',
  'error',
]);
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;
export const AutoBinding = z.object({ home: z.string(), serverId: z.string() });
export const connection = defineSettings({
  id: 'connection',
  scope: 'host',
  version: 1,
  schema: z.object({
    home: z.string().max(4096).default(''),
    serverId: z.string().max(200).default(''),
  }),
});
const id = z.string().min(1).max(200);
export const inspectConnection = defineRpc({
  name: 'connection.inspect',
  input: z.object({ home: z.string().max(4096), agentId: id }),
  output: z.object({ home: z.string(), serverId: z.string() }),
});
export const view = defineRpc({
  name: 'queue.view',
  input: z.object({ agentId: id }),
  output: z.object({
    state: State,
    connected: z.boolean(),
    connectionStatus: ConnectionStatus.optional(),
    error: z.string().nullable(),
    errorCode: z.string().nullable().optional(),
    home: z.string(),
    autoDetected: AutoBinding.nullable().optional(),
    now: z.number(),
  }),
});
/** Counts only; opening or refreshing an entry never reads provider state. */
export const counts = defineRpc({
  name: 'queue.counts',
  input: z.object({}),
  output: z.record(z.string(), z.number().int().nonnegative()),
});
export const launchList = defineRpc({
  name: 'launch.list',
  input: z.object({}),
  output: z.object({
    launches: z.array(LaunchSummary),
    connected: z.boolean(),
    connectionStatus: ConnectionStatus.optional(),
    error: z.string().nullable(),
    errorCode: z.string().nullable().optional(),
    autoDetected: AutoBinding.nullable().optional(),
    now: z.number().optional(),
  }),
});
export const launchCounts = defineRpc({
  name: 'launch.counts',
  input: z.object({}),
  output: z.record(
    z.string(),
    z.object({ count: z.number().int().positive(), needsReview: z.boolean() }),
  ),
});
export const launchRead = defineRpc({
  name: 'launch.read',
  input: z.object({ id }),
  output: Launch,
});
export const launchConnect = defineRpc({
  name: 'launch.connect',
  input: z.object({ home: z.string().max(4096) }),
  output: inspectConnection.output,
});
export const launchSubmit = defineRpc({
  name: 'launch.submit',
  input: LaunchInput,
  output: z.union([z.object({ id }), z.object({ rejected: z.string() })]),
});
export const launchEdit = defineRpc({
  name: 'launch.edit',
  input: z.object({
    id,
    revision: z.number().int().nonnegative(),
    action: z.enum(['cancel', 'update', 'check', 'retry', 'archive', 'unarchive', 'delete']),
    details: LaunchDetails.optional(),
  }),
  output: z.object({ launch: Launch, deleted: z.boolean().optional() }),
});
export const launchHistory = defineRpc({
  name: 'launch.history',
  input: z.object({
    targets: z
      .array(launchEdit.input.pick({ id: true, revision: true }))
      .min(1)
      .max(500),
    action: z.enum(['archive', 'delete']),
  }),
  output: z.object({ affected: z.number().int().nonnegative() }),
});
export const add = defineRpc({
  name: 'queue.add',
  input: z.object({
    agentId: id,
    requestId: id,
    text: z.string().trim().min(1).max(16000),
    trigger: Trigger,
    allowDelivery: z.boolean().optional(),
  }),
  output: z.object({ id: z.string() }),
});
/** Explicit rejection can unlock an editor; an RPC failure cannot. Keep queue.add compatible. */
export const submit = defineRpc({
  name: 'queue.submit',
  input: add.input,
  output: z.union([add.output, z.object({ rejected: z.string() })]),
});
export const edit = defineRpc({
  name: 'queue.edit',
  input: z.object({
    agentId: id,
    id,
    revision: z.number().int(),
    action: z.enum(['cancel', 'withdraw', 'up', 'edit']),
    text: z.string().trim().min(1).max(16000).optional(),
    trigger: Trigger.optional(),
    allowDelivery: z.boolean().optional(),
    requestId: id.optional(),
  }),
  output: z.object({ ok: z.boolean(), job: Job.optional() }),
});
/** Editing uses a receipt so a lost acknowledgement cannot schedule the message twice. */
export const revise = defineRpc({
  name: 'queue.revise',
  input: edit.input.extend({
    action: z.literal('edit'),
    requestId: id,
    text: z.string().trim().min(1).max(16000),
    trigger: Trigger,
  }),
  output: z.union([edit.output, z.object({ rejected: z.string() })]),
});
export const policy = defineRpc({
  name: 'policy.save',
  input: z.object({
    agentId: id,
    revision: z.number().int(),
    values: Policy.pick({
      automatic: true,
      paused: true,
      nativeGoalOff: true,
      retry: true,
      quotaResume: true,
      continueText: true,
      delay: true,
      maxRetries: true,
    }),
  }),
  output: z.object({ ok: z.boolean() }),
});
export const usageDashboard = defineRpc({
  name: 'usage.dashboard',
  input: z.object({
    period: UsagePeriod.default('day'),
    offset: z.number().int().min(-24).max(0).optional(),
    provider: z.string().max(80).optional(),
    model: z.string().max(160).optional(),
    tzOffsetMinutes: z.number().int().min(-840).max(840).optional(),
  }),
  output: UsageDashboardOutput,
});
export const usageSummary = defineRpc({
  name: 'usage.summary',
  input: z.object({
    tzOffsetMinutes: z.number().int().min(-840).max(840).optional(),
  }),
  output: UsageSummaryOutput,
});
export const usagePricingSave = defineRpc({
  name: 'usage.pricing.save',
  input: z.object({
    rules: z.array(ModelPriceRule).max(200),
  }),
  output: z.object({ ok: z.boolean(), rules: z.array(ModelPriceRule) }),
});
export const usageVerification = defineRpc({
  name: 'usage.verification',
  input: z.object({ enabled: z.boolean() }),
  output: z.object({ enabled: z.boolean() }),
});
export const usageManage = defineRpc({
  name: 'usage.manage',
  input: z.object({
    action: z.enum(['reset-calibration', 'clear-history', 'export']),
  }),
  output: z.object({
    ok: z.boolean(),
    exportedJson: z.string().optional(),
  }),
});
