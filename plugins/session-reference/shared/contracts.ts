import { defineRpc, defineSubscription, PluginAttachmentItemSchema } from '@getpaseo/plugin';
import { z } from 'zod';

const workspaceContext = z.object({
  workspaceId: z.string().max(200).optional(),
  projectId: z.string().max(1000).optional(),
  cwd: z.string().max(1000).optional(),
  excludeAgentId: z.string().max(200).optional(),
});
export type WorkspaceContext = z.infer<typeof workspaceContext>;

const workspaceMatch = z.enum(['workspace', 'directory', 'other']);
export type WorkspaceMatch = z.infer<typeof workspaceMatch>;

const scope = z.enum(['all', 'project', 'workspace']);
const projectKey = z.string().min(1).max(4096);
const filters = workspaceContext.extend({
  scope,
  // Without a selection, "project" follows the composer (including worktrees).
  selectedProject: projectKey.optional(),
  includeArchived: z.boolean(),
});

const projectOption = z.object({
  key: projectKey,
  name: z.string(),
  directory: z.string(),
  count: z.number().int().positive(),
});
export type ProjectOption = z.infer<typeof projectOption>;

export const listProjects = defineRpc({
  name: 'sessions.projects',
  input: z.object({
    excludeAgentId: workspaceContext.shape.excludeAgentId,
    includeArchived: z.boolean(),
  }),
  output: z.object({ projects: z.array(projectOption) }),
});

export const attachmentDetailsSchema = z.object({
  cwd: z.string(),
  timestamp: z.string(),
  archived: z.boolean(),
  workspaceName: z.string().nullable().optional(),
  projectName: z.string().optional(),
  workspaceMatch: workspaceMatch.optional(),
  provider: z.string().optional(),
  model: z.string().nullable().optional(),
  status: z.string().optional(),
  messageMatch: z.boolean().optional(),
});

export const sessionAttachmentItemSchema = PluginAttachmentItemSchema.extend({
  details: attachmentDetailsSchema.optional(),
});

export type SessionAttachmentItem = z.infer<typeof sessionAttachmentItemSchema>;

export const previewExcerptSchema = z.object({
  seq: z.number().int().nonnegative(),
  type: z.string(),
  timestamp: z.string(),
  text: z.string(),
  truncated: z.boolean(),
});

export type PreviewExcerpt = z.infer<typeof previewExcerptSchema>;

export const sessionSummarySchema = z.object({
  agentId: z.string(),
  identifier: z.string(),
  title: z.string(),
  agentTitle: z.string().optional(),
  projectName: z.string().optional(),
  projectKey: projectKey.optional(),
  cwd: z.string(),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  workspaceMatch: workspaceMatch.optional(),
  provider: z.string(),
  model: z.string().nullable(),
  status: z.string(),
  archived: z.boolean(),
  updatedAt: z.string(),
  lastUserMessageAt: z.string().nullable(),
  match: previewExcerptSchema.optional(),
});

export type SessionSummary = z.infer<typeof sessionSummarySchema>;

// The native picker sends only {query}. Hand the validated query back to the
// client to bind its live workspace before any history is fetched.
const pickerQuery = z.object({ query: z.string().max(300) });
export const pickerRequest = defineRpc({
  name: 'sessions.picker',
  input: pickerQuery,
  output: pickerQuery,
});

export const searchSessions = defineRpc({
  name: 'sessions.search',
  input: workspaceContext.extend(pickerQuery.shape),
  output: z.object({
    query: z.string().optional(),
    error: z.literal('history-unavailable').optional(),
    items: z.array(sessionAttachmentItemSchema),
  }),
});

export const listSessions = defineRpc({
  name: 'sessions.list',
  input: filters.extend({
    query: z.string().max(300).default(''),
    scope: scope.default('all'),
    titlesOnly: z.boolean().optional(),
    includeArchived: z.boolean().default(true),
    limit: z.number().int().min(1).max(60).default(30),
    offset: z.number().int().min(0).max(1999).optional(),
    recentMessages: z.boolean().optional(),
  }),
  output: z.object({
    items: z.array(sessionSummarySchema),
    nextOffset: z.number().int().positive().max(1999).optional(),
  }),
});

// Older hosts can still use the bounded picker RPC without subscriptions.
export const messageSearch =
  typeof defineSubscription === 'function'
    ? defineSubscription({
        name: 'sessions.messages',
        input: filters.extend({
          query: z.string().trim().min(1).max(300),
          deep: z.boolean(),
        }),
        event: z.object({
          items: z.array(sessionSummarySchema),
          scanned: z.number().int().nonnegative(),
          total: z.number().int().nonnegative(),
          failed: z.number().int().nonnegative(),
          more: z.boolean(),
          done: z.boolean(),
        }),
      })
    : null;

export const prepareSession = defineRpc({
  name: 'sessions.prepare',
  input: z.object({
    agentId: z.string().min(1).max(200),
  }),
  output: z.object({
    item: sessionAttachmentItemSchema.nullable(),
    error: z.enum(['empty-history', 'history-unavailable', 'not-found']).optional(),
  }),
});

export const previewSession = defineRpc({
  name: 'sessions.preview',
  input: z.object({
    agentId: z.string().min(1).max(200),
  }),
  output: z.object({
    agentId: z.string(),
    cutoffTime: z.string().nullable(),
    initial: previewExcerptSchema.nullable(),
    recent: z.array(previewExcerptSchema),
    prompts: z.array(previewExcerptSchema).max(3),
    hasMoreHistory: z.boolean(),
    error: z.enum(['empty-history', 'history-unavailable']).optional(),
  }),
});

export const referenceSchema = z
  .object({
    v: z.literal(1),
    host: z.string().min(1).max(200),
    agent: z.string().min(1).max(200),
    epoch: z.string().min(1).max(200),
    seq: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
    anchor: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type Reference = z.infer<typeof referenceSchema>;

const reference = z
  .string()
  .min(1)
  .max(4096)
  .describe('Exact reference token from the Session Reference attachment');
const seq = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
export const readInput = z.object({
  reference,
  view: z
    .enum(['overview', 'page', 'entry'])
    .default('overview')
    .describe(
      'Read mode: `overview` (initial request and recent excerpts), `page` (older entries before `beforeSeq`), or `entry` (chunked full text of `entrySeq`)',
    ),
  beforeSeq: seq.optional().describe('Exclusive older-page boundary returned by this tool'),
  entrySeq: seq.optional().describe('Required for entry: sequence of one item to read in chunks'),
  offset: z.number().int().nonnegative().default(0).describe('Character offset for entry chunks'),
  includeTools: z
    .boolean()
    .default(false)
    .describe('Include tool calls and results; reasoning is always excluded'),
});
export type ReadInput = z.infer<typeof readInput>;
export const searchInput = z.object({
  reference,
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Literal case-insensitive text, not a regular expression'),
  beforeSeq: seq.optional().describe('Continue the bounded scan with the returned nextBeforeSeq'),
  includeTools: z
    .boolean()
    .default(false)
    .describe('Include tool calls and results; reasoning is always excluded'),
});
export type SearchInput = z.infer<typeof searchInput>;
