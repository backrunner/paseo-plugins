import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

// Files above this size use chunked binary RPC so Paseo desktop's single-call
// `paseo:invoke` IPC never hits V8's string length limit (0x1fffffe8 chars).
export const DIRECT_FILE_READ_MAX_BYTES = 16 * 1024 * 1024;

// 2 MiB stays well below Paseo's 5.3 MiB routed host-channel frame cap,
// 32 MiB relay frame cap, and V8's 512 MiB string cap under any encoding.
export const CHUNK_READ_BYTES = 2 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
export const CHUNK_READ_CONCURRENCY = 4;

export const MEDIA_FILE_CHANGED_ERROR = 'MEDIA_FILE_CHANGED';
export const MEDIA_FILE_DELETED_ERROR = 'MEDIA_FILE_DELETED';

export const statMediaRpc = defineRpc({
  name: 'media.stat',
  input: z.object({
    workspaceId: z.string().min(1).optional(),
    path: z.string().min(1),
  }),
  output: z.object({
    status: z.enum(['ok', 'deleted', 'unsupported', 'large', 'empty']),
    size: z.number().int().nonnegative().optional(),
    version: z.string().optional(),
    limit: z.number().int().positive().optional(),
  }),
});

export const readMediaChunkRpc = defineRpc({
  name: 'media.read_chunk',
  input: z.object({
    workspaceId: z.string().min(1).optional(),
    path: z.string().min(1),
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive().max(MAX_CHUNK_BYTES),
    expectedVersion: z.string().min(1).optional(),
  }),
  output: z.instanceof(Uint8Array),
});

export function isInvokeStringLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Cannot create a string longer than 0x[0-9a-f]+ characters/i.test(message);
}

export function isRpcUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    /unknown (plugin )?(rpc|method)|method not found|not registered|not implemented|no server|does not support|unsupported/i.test(
      message,
    ) && !message.includes(MEDIA_FILE_CHANGED_ERROR)
  );
}
