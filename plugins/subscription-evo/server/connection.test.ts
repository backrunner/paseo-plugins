import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { PluginServerContext, PluginSettingsState } from '@getpaseo/plugin/server';
import type { z } from 'zod';
import contribute from '../index.server';
import { connection, view } from '../shared/contracts';
import { LocalBridge } from './bridge';
import { Store } from './store';

type Settings = PluginSettingsState<typeof connection.schema>;
const ready = (home = '', serverId = ''): Settings => ({
  status: 'ready',
  revision: '1',
  values: { home, serverId },
});

async function fixture(t: TestContext, read = async () => ready()) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const home = await mkdtemp(join(tmpdir(), 'evo-startup-'));
  const directory = join(home, 'subscription-evo');
  const original = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const attempts: { path: string; id: string | null }[] = [];
  const connections: LocalBridge[] = [];
  let offline = true;
  let change!: (s: Settings) => Promise<void>;
  let queue!: (input: { agentId: string }) => Promise<z.infer<typeof view.output>>;
  t.mock.method(LocalBridge, 'open', async (path: string, id: string | null) => {
    attempts.push({ path, id });
    if (offline) throw new Error('ECONNREFUSED');
    const bridge = new LocalBridge(home, id ?? 'self', () => {
      throw new Error('Offline tests must never create a socket');
    });
    bridge.observeAgents = () => () => {};
    connections.push(bridge);
    return bridge;
  });
  const cleanup = contribute({
    registerSettings: () => ({
      read,
      subscribe(listener: typeof change) {
        change = listener;
        return () => {};
      },
    }),
    handle(contract: { name: string }, handler: typeof queue) {
      if (contract.name === view.name) queue = handler;
    },
    addHook: () => () => {},
  } as unknown as PluginServerContext);
  let closed = false;
  const close = async () => {
    if (!closed) await cleanup();
    closed = true;
  };
  t.after(async () => {
    await close();
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
    await rm(home, { recursive: true, force: true });
  });
  return {
    home,
    directory,
    attempts,
    connections,
    close,
    online() {
      offline = false;
    },
    change: (state: Settings) => change(state),
    view: () => queue({ agentId: 'a' }),
    async advance(ms: number) {
      t.mock.timers.tick(ms);
      await setImmediate();
    },
  };
}

test('startup probes immediately, backs off without an app and ignores polling until the deadline', async (t) => {
  const f = await fixture(t);
  await f.advance(0);
  assert.deepEqual(f.attempts, [{ path: f.home, id: null }]);
  for (const delay of [1000, 2000, 4000, 8000, 15000, 15000]) {
    const count: number = f.attempts.length;
    await f.advance(delay - 1);
    const status = await f.view();
    assert.equal(status.connectionStatus, 'connecting');
    assert.equal(status.errorCode, null);
    assert.equal(f.attempts.length, count);
    await f.advance(1);
    assert.equal(f.attempts.length, count + 1);
  }
  f.online();
  await f.advance(15000);
  assert.equal(f.connections.length, 1, 'no client RPC needed to initiate recovery');
  const connected = await f.view();
  assert.equal(connected.connectionStatus, 'connected');
  assert.deepEqual(connected.autoDetected, { home: f.home, serverId: 'self' });
  assert.ok((await stat(f.directory + '.lock')).isDirectory());
  await f.change(ready(f.home, 'self'));
  assert.equal((await f.view()).autoDetected, null);
  await f.advance(60000);
  assert.equal(f.attempts.length, 8, 'saving the detected binding keeps the same engine');
  await f.close();
  await assert.rejects(stat(f.directory + '.lock'), { code: 'ENOENT' });
});

test('a failed settings read retries without guessing a home or ignoring a saved binding', async (t) => {
  let reads = 0;
  const f = await fixture(t, async () => {
    if (++reads === 1) throw new Error('busy');
    return ready('/saved', 'saved-host');
  });
  await f.advance(0);
  assert.equal(f.attempts.length, 0);
  await f.advance(1000);
  assert.deepEqual(f.attempts, [{ path: '/saved', id: 'saved-host' }]);
  await f.advance(1999);
  assert.equal((await f.view()).connectionStatus, 'connecting');
  assert.equal(f.attempts.length, 1);
  await f.advance(1);
  assert.deepEqual(f.attempts[1], f.attempts[0]);
  await f.change(ready('/new', 'new-host'));
  await f.advance(1000);
  assert.deepEqual(f.attempts.slice(2), Array(2).fill({ path: '/new', id: 'new-host' }));
  await f.close();
  await f.advance(60000);
  assert.equal(f.attempts.length, 4);
});

test('invalid settings and host identity errors stop retries until settings change', async (t) => {
  const f = await fixture(t, async () => ready('/incomplete'));
  assert.equal((await f.view()).errorCode, 'settings-invalid');
  await f.advance(30000);
  assert.equal(f.attempts.length, 0);
  const wrong = t.mock.method(LocalBridge, 'open', async () => {
    throw new Error('Daemon identity mismatch');
  });
  await f.change(ready('/saved', 'self'));
  assert.equal((await f.view()).errorCode, 'wrong-daemon');
  await f.advance(30000);
  assert.equal(wrong.mock.callCount(), 1);
  wrong.mock.restore();
  f.online();
  await f.change(ready());
  assert.equal((await f.view()).connected, true);
});

test('lock contention releases the startup reader and retries with the verified host pinned', async (t) => {
  const f = await fixture(t);
  await f.advance(0);
  const owner = new Store(f.directory);
  await owner.open();
  try {
    f.online();
    await f.advance(1000);
    assert.equal((await f.view()).connectionStatus, 'connecting');
    await assert.rejects(f.connections[0].probe(), /Connection stopped/);
  } finally {
    await owner.close();
  }
  await f.advance(2000);
  assert.equal((await f.view()).connected, true);
  assert.deepEqual(f.attempts.at(-1), { path: f.home, id: 'self' });
});

test('a late handshake cannot start the scheduler after settings change', async (t) => {
  const f = await fixture(t);
  let finish!: (bridge: LocalBridge) => void;
  const pending = new Promise<LocalBridge>((resolve) => {
    finish = resolve;
  });
  const opening = t.mock.method(LocalBridge, 'open', () => pending);
  await f.advance(0);
  assert.equal(opening.mock.callCount(), 1);
  const changed = f.change(ready('/incomplete'));
  const old = new LocalBridge(f.home, 'old');
  finish(old);
  await changed;
  await assert.rejects(old.probe(), /Connection stopped/);
  await assert.rejects(stat(f.directory), { code: 'ENOENT' });
  assert.equal((await f.view()).errorCode, 'settings-invalid');
});
