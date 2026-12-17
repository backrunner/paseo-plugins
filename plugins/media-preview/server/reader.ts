import type { BigIntStats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { RpcInput, RpcOutput } from '@getpaseo/plugin';
import { maxPreviewBytes, mediaFormat, type MediaKind } from '../shared/media';
import {
  MAX_CHUNK_BYTES,
  MEDIA_FILE_CHANGED_ERROR,
  MEDIA_FILE_DELETED_ERROR,
  type readMediaChunkRpc,
  type statMediaRpc,
} from '../shared/rpc';

export type WorkspaceDirResolver = (workspaceId: string) => Promise<string | null>;

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function fileVersion(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
}

async function resolveTarget(
  rawPath: string,
  workspaceId: string | undefined,
  resolveWorkspaceDir?: WorkspaceDirResolver,
): Promise<
  | { status: 'ok'; resolvedPath: string; kind: MediaKind }
  | { status: 'deleted' }
  | { status: 'unsupported' }
> {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('Invalid file path');
  }
  let candidate: string;
  if (path.isAbsolute(rawPath)) {
    candidate = path.resolve(rawPath);
  } else {
    const cwd = workspaceId && resolveWorkspaceDir ? await resolveWorkspaceDir(workspaceId) : null;
    if (!cwd) throw new Error('Relative file path requires an active workspace');
    candidate = path.resolve(cwd, rawPath);
  }

  let resolvedPath: string;
  try {
    resolvedPath = await realpath(candidate);
  } catch (error) {
    if (isMissingFileError(error)) return { status: 'deleted' };
    throw error;
  }

  const format = mediaFormat(path.extname(candidate)) ?? mediaFormat(path.extname(resolvedPath));
  if (!format) return { status: 'unsupported' };
  return { status: 'ok', resolvedPath, kind: format[0] };
}

export async function statMediaFile(
  input: RpcInput<typeof statMediaRpc>,
  resolveWorkspaceDir?: WorkspaceDirResolver,
): Promise<RpcOutput<typeof statMediaRpc>> {
  const target = await resolveTarget(input.path, input.workspaceId, resolveWorkspaceDir);
  if (target.status !== 'ok') return { status: target.status };

  let info: BigIntStats;
  try {
    info = await stat(target.resolvedPath, { bigint: true });
  } catch (error) {
    if (isMissingFileError(error)) return { status: 'deleted' };
    throw error;
  }

  if (!info.isFile()) return { status: 'unsupported' };

  const size = Number(info.size);
  const limit = maxPreviewBytes(target.kind, 'web');
  if (!Number.isSafeInteger(size) || size > limit) {
    return { status: 'large', limit };
  }
  if (size === 0) {
    return { status: 'empty', size: 0, version: fileVersion(info) };
  }
  return {
    status: 'ok',
    size,
    version: fileVersion(info),
    limit,
  };
}

export async function readMediaChunk(
  input: RpcInput<typeof readMediaChunkRpc>,
  resolveWorkspaceDir?: WorkspaceDirResolver,
): Promise<Uint8Array> {
  const target = await resolveTarget(input.path, input.workspaceId, resolveWorkspaceDir);
  if (target.status === 'deleted') throw new Error(MEDIA_FILE_DELETED_ERROR);
  if (target.status === 'unsupported') throw new Error('Unsupported media file');

  if (input.length <= 0 || input.length > MAX_CHUNK_BYTES) {
    throw new Error('Invalid chunk length');
  }

  let handle;
  try {
    handle = await open(target.resolvedPath, 'r');
  } catch (error) {
    if (isMissingFileError(error)) throw new Error(MEDIA_FILE_DELETED_ERROR);
    throw error;
  }

  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new Error('Unsupported media file');

    const size = Number(info.size);
    const limit = maxPreviewBytes(target.kind, 'web');
    if (!Number.isSafeInteger(size) || size > limit) {
      throw new Error('File exceeds media preview limit');
    }

    const version = fileVersion(info);
    if (input.expectedVersion && version !== input.expectedVersion) {
      throw new Error(MEDIA_FILE_CHANGED_ERROR);
    }

    if (input.offset >= size || size === 0) {
      return new Uint8Array(0);
    }

    const readLen = Math.min(input.length, size - input.offset);
    const buffer = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        readLen - totalRead,
        input.offset + totalRead,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }

    if (totalRead < readLen && input.expectedVersion) {
      throw new Error(MEDIA_FILE_CHANGED_ERROR);
    }

    return new Uint8Array(buffer.buffer, buffer.byteOffset, totalRead);
  } finally {
    await handle.close();
  }
}
