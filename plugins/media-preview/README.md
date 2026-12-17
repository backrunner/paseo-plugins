# Media Preview

Paseo file panel for audio, video, and 3D models (`glb`, `gltf`, `stl`, `obj`, `ply`). See [OVERVIEW.md](OVERVIEW.md) or [中文说明](OVERVIEW.zh-CN.md) for capabilities and limits.

From the workspace root:

```sh
pnpm install
pnpm --filter @paseo-plugins/media-preview typecheck
pnpm --filter @paseo-plugins/media-preview test
pnpm --filter @paseo-plugins/media-preview test:browser
paseo plugin install /absolute/path/to/paseo-plugins/plugins/media-preview --home /absolute/path/to/paseo-home
```

Plugins must already be enabled on the target daemon. Source changes require `paseo plugin reload media-preview --home /absolute/path/to/paseo-home`. A daemon restart is unnecessary.

The browser check requires FFmpeg on PATH and Google Chrome. It generates test audio, video, and 3D model fixtures in a temporary directory, runs the actual panel with React Native Web and a fixture file handle (including simulated mobile `HtmlFrame` under Paseo's exact CSP), and prints the screenshot directory. Set `MEDIA_TEST_BROWSER=chromium` to use Playwright's installed Chromium instead. This test does not connect to or alter a Paseo daemon.

The plugin combines a client file panel with a lightweight server entry (`index.server.ts` / `server/reader.ts`) for chunked binary RPC reads (`media.stat`, `media.read_chunk`). Files up to 16 MiB use Paseo's `file.url()` / `file.readBytes()` directly; larger files (and any read that hits host IPC V8 string limits) stream in 2 MiB binary chunks and assemble into a plugin-managed `blob:` URL (revoked on replacement, deletion, or unmount). Pure 3D format parsers live in `shared/model3d.ts`; RPC contracts live in `shared/rpc.ts`; cross-platform layout and copy live in `client/panel.tsx` and `client/messages.ts`; mobile `HtmlFrame` streaming lives in `client/frame.tsx`; browser DOM/WebGL, Blob URL helpers, and HTML frame templates are isolated in `client/web.ts`. `client/load.ts` owns read/watch races, chunked transfer progress, and loading/error states.

Size limits (1 GiB desktop/web media, 128 MiB desktop/web 3D, 48 MiB mobile media, 32 MiB mobile 3D) are pre-read checks against the latest host stat, not a hard memory guarantee during a concurrent file replacement. Paseo's public file API does not expose a byte limit or a cancel signal. Superseded reads cannot update the viewer, but an in-flight host read may still finish.

Changes received while a read is in flight are coalesced into one subsequent read. A single observer never starts multiple full-file reads concurrently.
