import type { PluginFile } from '@getpaseo/plugin/client';
import {
  maxPreviewBytes,
  mediaFormat,
  type MediaKind,
  type PreviewTransport,
} from '../shared/media';

export type FileState =
  | { status: 'loading' }
  | { status: 'ready'; kind: 'audio' | 'video'; url: string }
  | { status: 'ready-bytes'; kind: MediaKind; bytes: Uint8Array }
  | {
      status: 'blocked';
      reason: 'large' | 'empty' | 'unsupported' | 'deleted';
      limit?: number;
    }
  | { status: 'error'; message: string };

export interface ObserveFileOptions {
  transport?: PreviewTransport;
}

// Stop old reads from reviving a deleted/replaced file or an unmounted player.
// URLs belong to Paseo. The plugin must never revoke them.
export function observeFile(
  file: PluginFile,
  update: (state: FileState) => void,
  options: ObserveFileOptions = {},
) {
  const transport: PreviewTransport = options.transport ?? 'web';
  let active = true,
    generation = 0,
    reading = false,
    pending = false;
  const load = async () => {
    if (!active) return;
    const current = ++generation;
    pending = false;
    const format = mediaFormat(file.extension);
    if (!format) {
      update({ status: 'blocked', reason: 'unsupported' });
      return;
    }
    const [kind] = format;
    const limit = maxPreviewBytes(kind, transport);
    if (file.size > limit) {
      update({ status: 'blocked', reason: 'large', limit });
      return;
    }
    if (file.size === 0) {
      update({ status: 'blocked', reason: 'empty' });
      return;
    }
    update({ status: 'loading' });
    // The host cannot cancel file.url() / file.readBytes(). Coalesce changes instead of
    // holding several full-size transfers in memory at the same time.
    if (reading) {
      pending = true;
      return;
    }
    reading = true;
    pending = false;
    try {
      const needsBytes = transport === 'frame' || kind === 'model';
      if (needsBytes) {
        const bytes = await file.readBytes();
        if (active && current === generation) {
          if (bytes.byteLength > limit || file.size > limit) {
            update({ status: 'blocked', reason: 'large', limit });
          } else if (bytes.byteLength === 0) {
            update({ status: 'blocked', reason: 'empty' });
          } else {
            update({ status: 'ready-bytes', kind, bytes });
          }
        }
      } else {
        const url = await file.url();
        if (active && current === generation) {
          if (file.size > limit) update({ status: 'blocked', reason: 'large', limit });
          else if (!url.startsWith('blob:'))
            update({ status: 'error', message: 'Expected a local media URL' });
          else update({ status: 'ready', kind, url });
        }
      }
    } catch (error) {
      if (active && current === generation)
        update({
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
    } finally {
      reading = false;
      if (active && pending) void load();
    }
  };
  const unwatch = file.watch((event) => {
    if (!active) return;
    if (event.type === 'deleted') {
      generation++;
      pending = false;
      update({ status: 'blocked', reason: 'deleted' });
    } else if (event.type === 'changed') void load();
  });
  void load();
  return () => {
    active = false;
    generation++;
    unwatch();
  };
}
