import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

const session = z.object({ agentId: z.string().min(1), workspaceId: z.string().min(1) });

export const inspect = defineRpc({
  name: 'session-git.inspect',
  input: session,
  output: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('directory'),
      cwd: z.string(),
      registeredCwd: z.string(),
    }),
    z.object({
      kind: z.enum(['main', 'linked']),
      cwd: z.string(),
      registeredCwd: z.string(),
      root: z.string(),
      branch: z.string().nullable(),
      commit: z.string().nullable(),
      source: z.enum(['session', 'timeline', 'claude']),
      recordedBranch: z.string().nullable(),
    }),
  ]),
});

export const branches = defineRpc({
  name: 'session-git.branches',
  input: session,
  output: z.object({
    busy: z.boolean(),
    items: z.array(z.object({ name: z.string(), occupied: z.boolean() })),
  }),
});

export const switchBranch = defineRpc({
  name: 'session-git.switch',
  input: session.extend({
    target: z.string().min(1),
    root: z.string(),
    head: z.string(),
    cwd: z.string(),
  }),
  output: z.enum(['ok', 'busy', 'changed', 'dirty', 'blocked']),
});
