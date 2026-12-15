import { defineRpc, defineSettings, defineSubscription } from '@getpaseo/plugin';
import { z } from 'zod';

export const writeModeSchema = z.enum(['dotenv', 'json', 'template', 'raw']);
export type WriteMode = z.output<typeof writeModeSchema>;

export const pathPolicySchema = z.enum(['warn-outside', 'workspace-only']);
export type PathPolicy = z.output<typeof pathPolicySchema>;

export const fileModeSchema = z.enum(['0600', '0644']);
export type NewFileMode = z.output<typeof fileModeSchema>;

export const secureWriteConfigSchema = z.object({
  pathPolicy: pathPolicySchema.default('warn-outside'),
  autoPopup: z.boolean().default(true),
  notifyOnRequest: z.boolean().default(true),
  allowBackgroundAgents: z.boolean().default(false),
  timeoutSeconds: z.number().int().min(30).max(540).default(300),
  newFileMode: fileModeSchema.default('0600'),
});
export type SecureWriteConfig = z.output<typeof secureWriteConfigSchema>;

export const DEFAULT_CONFIG: SecureWriteConfig = {
  pathPolicy: 'warn-outside',
  autoPopup: true,
  notifyOnRequest: true,
  allowBackgroundAgents: false,
  timeoutSeconds: 300,
  newFileMode: '0600',
};

export const secureWriteSettings = defineSettings({
  id: 'config',
  scope: 'host',
  version: 1,
  schema: secureWriteConfigSchema,
});

export const secretFieldSpecSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_.-]+$/, 'Field id must contain only letters, digits, _, ., or -')
    .describe(
      'Unique field identifier. In `template` mode, referenced as `{{id}}`. In `dotenv` mode, used as the env var name when `target` is omitted.',
    ),
  label: z
    .string()
    .min(1)
    .max(120)
    .describe('Human-readable label shown to the user in the secure input dialog.'),
  target: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      'Destination key/path within the file. Required for `json` (dot path like "providers.openai.apiKey" or JSON Pointer "/providers/openai/apiKey"). Optional for `dotenv` (defaults to `id`, must be a valid env var name). Ignored for `template` and `raw`.',
    ),
  description: z
    .string()
    .max(300)
    .optional()
    .describe('Optional helper text explaining where to obtain the value or expected format.'),
  placeholder: z
    .string()
    .max(120)
    .optional()
    .describe('Optional non-secret input placeholder hint (e.g., "sk-...").'),
  multiline: z
    .boolean()
    .optional()
    .describe('Set true for multi-line secrets such as PEM keys or certificates.'),
  required: z
    .boolean()
    .optional()
    .describe('Whether the user must enter a non-empty value. Defaults to true.'),
});
export type SecretFieldSpec = z.output<typeof secretFieldSpecSchema>;

export const secureWriteToolInputSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(1024)
    .describe(
      'Target file path. Relative paths resolve from the agent working directory; `~/` expands to the home directory.',
    ),
  mode: writeModeSchema.describe(
    'Write mode: `dotenv` (upsert KEY=VALUE), `json` (upsert JSON paths), `template` (replace {{id}} placeholders in template), or `raw` (write single secret as full file contents).',
  ),
  reason: z
    .string()
    .min(1)
    .max(500)
    .describe(
      'Short explanation shown to the user describing why this secret is needed and how it will be used.',
    ),
  fields: z
    .array(secretFieldSpecSchema)
    .min(1)
    .max(16)
    .describe('Secret fields to prompt the user for. `raw` mode requires exactly 1 field.'),
  template: z
    .string()
    .max(65536)
    .optional()
    .describe(
      'Required for `template` mode: full file template containing `{{fieldId}}` placeholders for every declared field.',
    ),
  overwrite: z
    .boolean()
    .optional()
    .describe(
      'For `template` and `raw` modes: must be true to overwrite an existing file. Ignored for `dotenv` and `json` which merge/upsert non-destructively.',
    ),
  createDirectories: z
    .boolean()
    .optional()
    .describe('Create missing parent directories if needed. Defaults to true.'),
  trailingNewline: z
    .boolean()
    .optional()
    .describe('For `raw` mode: append a trailing newline if not present. Defaults to true.'),
});
export type SecureWriteToolInput = z.output<typeof secureWriteToolInputSchema>;

export const previewActionSchema = z.enum(['add', 'update', 'replace', 'write']);
export type PreviewAction = z.output<typeof previewActionSchema>;

export const previewEntrySchema = z.object({
  fieldId: z.string(),
  key: z.string(),
  label: z.string(),
  action: previewActionSchema,
});
export type PreviewEntry = z.output<typeof previewEntrySchema>;

export const gitWarningSchema = z.enum(['tracked', 'not-ignored']).nullable();
export type GitWarning = z.output<typeof gitWarningSchema>;

export const sensitivePathKindSchema = z
  .enum(['git-internal', 'ssh', 'shell-profile', 'system-dir'])
  .nullable();
export type SensitivePathKind = z.output<typeof sensitivePathKindSchema>;

export const pendingRequestSchema = z.object({
  requestId: z.string(),
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  agentTitle: z.string().nullable(),
  agentProvider: z.string(),
  cwd: z.string(),
  requestedPath: z.string(),
  resolvedPath: z.string(),
  displayPath: z.string(),
  symlinkTarget: z.string().nullable(),
  outsideWorkspace: z.boolean(),
  sensitivePathKind: sensitivePathKindSchema,
  gitWarning: gitWarningSchema,
  fileExists: z.boolean(),
  sharedRead: z.boolean().optional(),
  willOverwrite: z.boolean(),
  newFileMode: fileModeSchema,
  mode: writeModeSchema,
  reason: z.string(),
  fields: z.array(secretFieldSpecSchema),
  previewEntries: z.array(previewEntrySchema),
  templatePreview: z.string().nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
});
export type PendingRequest = z.output<typeof pendingRequestSchema>;

export const requestStatusSchema = z.enum([
  'pending',
  'written',
  'cancelled',
  'expired',
  'aborted',
]);
export type RequestStatus = z.output<typeof requestStatusSchema>;

export const TIMELINE_KIND = 'secure-write-request' as const;

export const timelineItemDataSchema = z.object({
  requestId: z.string(),
  status: requestStatusSchema,
  displayPath: z.string(),
  resolvedPath: z.string(),
  outsideWorkspace: z.boolean(),
  mode: writeModeSchema,
  reason: z.string(),
  fieldLabels: z.array(z.string()),
  targetKeys: z.array(z.string()),
  createdFile: z.boolean().optional(),
  createdAt: z.number(),
  expiresAt: z.number(),
  resolvedAt: z.number().optional(),
});
export type TimelineItemData = z.output<typeof timelineItemDataSchema>;

export const pendingWatchEventSchema = z.object({
  type: z.literal('snapshot'),
  requests: z.array(pendingRequestSchema),
});
export type PendingWatchEvent = z.output<typeof pendingWatchEventSchema>;

export const pendingWatch = defineSubscription({
  name: 'secure-write.pending.watch',
  input: z.object({}),
  event: pendingWatchEventSchema,
});

export const listPendingRpc = defineRpc({
  name: 'secure-write.pending.list',
  input: z.object({}),
  output: z.object({
    requests: z.array(pendingRequestSchema),
  }),
});

export const submitSecretResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('written'),
    path: z.string(),
    createdFile: z.boolean(),
    fieldsWritten: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal('validation_error'),
    error: z.string(),
    fieldErrors: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    status: z.literal('not_found'),
    error: z.string(),
  }),
  z.object({
    status: z.literal('error'),
    error: z.string(),
    code: z.enum(['busy', 'target_changed', 'write_failed']).optional(),
  }),
]);
export type SubmitSecretResult = z.output<typeof submitSecretResultSchema>;

export const submitSecretRpc = defineRpc({
  name: 'secure-write.submit',
  input: z.object({
    requestId: z.string().min(1),
    values: z.record(z.string(), z.string()),
    confirmRisk: z.boolean().optional(),
  }),
  output: submitSecretResultSchema,
});

export const rejectSecretRpc = defineRpc({
  name: 'secure-write.reject',
  input: z.object({
    requestId: z.string().min(1),
    reason: z.string().max(200).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    status: z.enum(['cancelled', 'not_found', 'busy']),
  }),
});

export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_JSON_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

export function parseJsonTargetPath(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('JSON target path must not be empty');
  let segments: string[];
  if (trimmed.startsWith('/')) {
    const parts = trimmed.slice(1).split('/');
    if (parts.some((p) => !p || /~(?![01])/.test(p))) {
      throw new Error(`Invalid JSON pointer path: "${raw}"`);
    }
    segments = parts.map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  } else {
    segments = trimmed.split('.');
    if (segments.some((s) => s.length === 0)) {
      throw new Error(`Invalid JSON dot path: "${raw}"`);
    }
  }
  for (const segment of segments) {
    if (FORBIDDEN_JSON_SEGMENTS.has(segment)) {
      throw new Error(`Forbidden JSON path segment "${segment}" in "${raw}"`);
    }
  }
  return segments;
}

export interface ValidatedTargetPlan {
  /** Maps fieldId -> normalized target key/path/placeholder */
  targets: Record<string, string>;
  /** For json mode: maps fieldId -> parsed path segments */
  jsonSegments: Record<string, string[]>;
}

export function validateToolInputSemantics(
  input: SecureWriteToolInput,
): { ok: true; plan: ValidatedTargetPlan } | { ok: false; error: string } {
  if (!input.path.trim() || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(input.path)) {
    return { ok: false, error: 'Target path must be nonempty and free of control characters.' };
  }

  const seenFieldIds = new Set<string>();
  for (const field of input.fields) {
    if (Object.hasOwn(Object.prototype, field.id) || field.id === 'prototype') {
      return { ok: false, error: `Reserved field id "${field.id}".` };
    }
    if (seenFieldIds.has(field.id)) {
      return { ok: false, error: `Duplicate field id "${field.id}".` };
    }
    seenFieldIds.add(field.id);
  }

  const targets: Record<string, string> = {};
  const jsonSegments: Record<string, string[]> = {};

  if (input.mode === 'dotenv') {
    if (input.template !== undefined) {
      return { ok: false, error: '`template` is only valid in `template` mode.' };
    }
    const seenKeys = new Set<string>();
    for (const field of input.fields) {
      const key = (field.target ?? field.id).trim();
      if (!ENV_VAR_NAME_RE.test(key)) {
        return {
          ok: false,
          error: `Invalid dotenv key "${key}" for field "${field.id}". Keys must match ${ENV_VAR_NAME_RE.source}.`,
        };
      }
      if (seenKeys.has(key)) {
        return { ok: false, error: `Duplicate dotenv key "${key}".` };
      }
      seenKeys.add(key);
      targets[field.id] = key;
    }
  } else if (input.mode === 'json') {
    if (input.template !== undefined) {
      return { ok: false, error: '`template` is only valid in `template` mode.' };
    }
    const allPaths: Array<{ fieldId: string; raw: string; segments: string[] }> = [];
    for (const field of input.fields) {
      const raw = (field.target ?? field.id).trim();
      let segments: string[];
      try {
        segments = parseJsonTargetPath(raw);
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : `Invalid JSON path "${raw}".`,
        };
      }
      allPaths.push({ fieldId: field.id, raw, segments });
      // Keep the pointer notation when a literal dot is part of a key.
      targets[field.id] = raw;
      jsonSegments[field.id] = segments;
    }
    for (let i = 0; i < allPaths.length; i++) {
      for (let j = i + 1; j < allPaths.length; j++) {
        const a = allPaths[i].segments;
        const b = allPaths[j].segments;
        const minLen = Math.min(a.length, b.length);
        let shared = true;
        for (let k = 0; k < minLen; k++) {
          if (a[k] !== b[k]) {
            shared = false;
            break;
          }
        }
        if (shared) {
          return {
            ok: false,
            error: `Conflicting JSON target paths "${allPaths[i].raw}" and "${allPaths[j].raw}".`,
          };
        }
      }
    }
  } else if (input.mode === 'template') {
    if (!input.template || input.template.length === 0) {
      return { ok: false, error: '`template` mode requires a non-empty `template` string.' };
    }
    for (const field of input.fields) {
      const token = `{{${field.id}}}`;
      if (!input.template.includes(token)) {
        return {
          ok: false,
          error: `Template does not contain placeholder ${token} for field "${field.id}".`,
        };
      }
      targets[field.id] = token;
    }
  } else if (input.mode === 'raw') {
    if (input.template !== undefined) {
      return { ok: false, error: '`template` is only valid in `template` mode.' };
    }
    if (input.fields.length !== 1) {
      return { ok: false, error: '`raw` mode requires exactly one field.' };
    }
    targets[input.fields[0].id] = '(file content)';
  }

  return { ok: true, plan: { targets, jsonSegments } };
}

export function requiresRiskConfirmation(
  request: Pick<PendingRequest, 'outsideWorkspace' | 'sensitivePathKind'>,
): boolean {
  return request.outsideWorkspace || request.sensitivePathKind !== null;
}
