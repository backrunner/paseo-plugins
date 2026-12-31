// Opt-in local integration check. Invokes only installed search, preview and read
// operations. No agent is created, prompted, stopped, reloaded or archived.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const args = process.argv.slice(2);
if (
  args.length !== 4 ||
  args[0] !== '--home' ||
  !isAbsolute(args[1]) ||
  args[2] !== '--query' ||
  !args[3]
) {
  throw new Error('Use --home /absolute/paseo/home --query title-or-directory');
}
const home = realpathSync(args[1]);
const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(root, 'plugins/session-reference');
const require = createRequire(resolve(source, 'package.json'));
const { createHostClient } = require('@getpaseo/client/node');
const { createPaseoApi } = require('@getpaseo/client');
const { assertPluginCompatibility } = require('@getpaseo/protocol/plugin-requirements');
const manifest = require(resolve(source, 'paseo-plugin.json'));
const appVersion = require(resolve(source, 'package.json')).devDependencies['@getpaseo/client'];
const pid = JSON.parse(readFileSync(resolve(home, 'paseo.pid'), 'utf8'));
assert.match(pid.listen, /^(127\.0\.0\.1|\[::1\]):\d+$/);
const credentialPath = resolve(home, 'local-credential');
const stat = lstatSync(credentialPath);
assert.ok(stat.isFile() && !stat.isSymbolicLink());
if (process.platform !== 'win32') {
  assert.equal(stat.uid, process.getuid());
  assert.equal(stat.mode & 0o077, 0);
}
const client = createHostClient(pid.listen, {
  clientId: 'session-reference-integration-check',
  clientType: 'cli',
  appVersion,
  // Paseo classifies all plugin RPC invocations as daemon.manage, even read-only ones.
  sessionPermissions: ['daemon.read', 'workspace.read', 'daemon.manage'],
  localCredential: () => {
    assert.equal(JSON.parse(readFileSync(resolve(home, 'paseo.pid'), 'utf8')).listen, pid.listen);
    const credential = readFileSync(credentialPath, 'utf8').trim();
    assert.match(credential, /^[A-Za-z0-9_-]{43}$/);
    return credential;
  },
  reconnect: { enabled: false },
  connectTimeoutMs: 5000,
});
let api;
let cleanup;
try {
  await client.connect();
  const info = client.getLastServerInfoMessage();
  assert.equal(info.serverId, pid.serverId);
  assertPluginCompatibility({ ...manifest, version: info.version, runtime: 'daemon' });
  api = createPaseoApi(client);
  const catalog = await client.invokePluginRpc('session-reference', 'sessions.search', {
    query: args[3],
  });
  assert.equal(catalog.error, undefined, 'The daemon could not read matching conversation history');
  assert.ok(catalog.items.length > 0, 'No readable source found');
  const listed = await client.invokePluginRpc('session-reference', 'sessions.list', {
    query: args[3],
    includeArchived: true,
    scope: 'all',
    limit: 20,
  });
  assert.ok(
    Array.isArray(listed.items) && listed.items.length > 0,
    'sessions.list returned no items',
  );
  let selected;
  for (const item of catalog.items) {
    const token = item.text.match(/Reference: (\S+)/)?.[1];
    assert.ok(token);
    const ref = JSON.parse(Buffer.from(token, 'base64url').toString());
    // Native quick search can also return message-only hits outside the metadata page.
    if (!listed.items.some((summary) => summary.agentId === ref.agent)) continue;
    const handle = api.agents.ref(ref.agent);
    const snapshot = await handle.refresh();
    if (handle.status !== 'running' && handle.status !== 'initializing') {
      selected = { token, ref, item, snapshot };
      break;
    }
  }
  assert.ok(selected, 'Use a query matching an idle source for repeatable checks');
  const sourceSummary = listed.items.find((item) => item.agentId === selected.ref.agent);
  assert.ok(sourceSummary);
  const placement = selected.snapshot?.project;
  if (placement?.workspaceName?.trim()) {
    assert.ok(
      sourceSummary.title === placement.workspaceName.trim().slice(0, 200),
      'Expected the Paseo workspace title',
    );
  }
  assert.ok(sourceSummary.title === selected.item.title, 'Picker title differs from the browser');
  const workspaceContext = {
    projectId: placement?.projectKey,
    workspaceId: sourceSummary.workspaceId ?? undefined,
    cwd: sourceSummary.cwd,
  };
  const picker = await client.invokePluginRpc('session-reference', 'sessions.picker', {
    query: '',
  });
  assert.equal(picker.query, '');
  const ranked = await client.invokePluginRpc('session-reference', 'sessions.list', {
    ...workspaceContext,
    query: picker.query,
    scope: 'project',
    includeArchived: true,
    limit: 40,
  });
  const projects = await client.invokePluginRpc('session-reference', 'sessions.projects', {
    includeArchived: true,
  });
  assert.ok(projects.projects.some((p) => p.key === sourceSummary.projectKey));
  assert.ok(
    ranked.items.length &&
      ranked.items.every((item) => item.projectKey === sourceSummary.projectKey),
  );
  const other = projects.projects.find((p) => p.key !== sourceSummary.projectKey);
  if (other) {
    const filtered = await client.invokePluginRpc('session-reference', 'sessions.list', {
      ...workspaceContext,
      scope: 'project',
      selectedProject: other.key,
      includeArchived: true,
      limit: 10,
    });
    assert.ok(
      filtered.items.length && filtered.items.every((item) => item.projectKey === other.key),
    );
  }
  const byTitle = await client.invokePluginRpc('session-reference', 'sessions.list', {
    ...workspaceContext,
    query: sourceSummary.title,
    scope: 'all',
    titlesOnly: true,
    includeArchived: true,
    limit: 20,
  });
  assert.ok(
    byTitle.items[0]?.title.toLowerCase() === sourceSummary.title.toLowerCase(),
    'Expected an exact title first',
  );
  const contextual = await client.invokePluginRpc('session-reference', 'sessions.search', {
    ...workspaceContext,
    query: args[3],
    excludeAgentId: selected.ref.agent,
  });
  assert.ok(contextual.items.every((item) => !item.id.startsWith(selected.ref.agent + ':')));
  const prepared = await client.invokePluginRpc('session-reference', 'sessions.prepare', {
    agentId: selected.ref.agent,
  });
  assert.equal(prepared.error, undefined);
  assert.ok(prepared.item?.title === sourceSummary.title, 'Prepared attachment lost the title');
  assert.ok(prepared.item && prepared.item.text.includes('Reference: '));
  const preview = await client.invokePluginRpc('session-reference', 'sessions.preview', {
    agentId: selected.ref.agent,
  });
  assert.equal(preview.error, undefined);
  assert.ok(preview.prompts.length <= 3);
  assert.ok(
    preview.prompts.every(
      (p, i) => p.type === 'user_message' && (!i || p.seq < preview.prompts[i - 1].seq),
    ),
  );
  const sample =
    preview.prompts[0] ??
    preview.recent.find((item) => item.type === 'assistant_message') ??
    preview.initial;
  assert.ok(sample, 'Expected an excerpt to search');
  const needle = Array.from(sample.text.trim().replace(/\s+/g, ' ')).slice(0, 24).join('');
  const timeout = AbortSignal.timeout(20000);
  const messages = client.observePluginRpc(
    'session-reference',
    'sessions.messages',
    {
      ...workspaceContext,
      query: needle,
      scope: 'project',
      selectedProject: sourceSummary.projectKey,
      includeArchived: true,
      deep: true,
    },
    { signal: timeout },
  );
  let searched = 0;
  try {
    const hit = new Promise((resolve, reject) => {
      timeout.addEventListener('abort', () => reject(new Error('Message search timed out')), {
        once: true,
      });
      messages.subscribe({
        snapshot() {},
        update(message) {
          if (message.type === 'plugin.rpc.closed')
            return reject(new Error('Search closed before a matching message arrived'));
          if (message.type !== 'plugin.rpc.event') return;
          const { items, scanned, done } = message.payload.event;
          searched = scanned;
          const source = items.find((item) => item.agentId === selected.ref.agent);
          if (source) resolve(source);
          else if (done) reject(new Error('Expected source conversation in content search'));
        },
        error: reject,
      });
    });
    const [, matched] = await Promise.all([messages.ready, hit]);
    assert.ok(['user_message', 'assistant_message'].includes(matched.match.type));
    assert.ok(matched.match.text.toLowerCase().includes(needle.split(' ')[0].toLowerCase()));
  } finally {
    await messages.release();
  }
  const compiled = await build({
    entryPoints: [resolve(source, 'index.server.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    write: false,
    external: ['@getpaseo/plugin', '@getpaseo/plugin/server', 'zod'],
    logLevel: 'silent',
  });
  const contribute = new Function(
    'require',
    `const module={exports:{}}; ${compiled.outputFiles[0].text}; return module.exports.default;`,
  )(require);
  let hook;
  cleanup = contribute({
    handle() {},
    addHook(name, callback) {
      assert.equal(name, 'agent.open.before');
      hook = callback;
      return () => {};
    },
  });
  assert.equal(await hook({ request: { purpose: 'history', tools: [] } }), undefined);
  const launch = await hook({ request: { purpose: 'interactive', tools: [] } });
  assert.deepEqual(
    launch.tools.map((t) => t.name),
    ['session_reference_read', 'session_reference_search'],
  );
  const context = { paseo: api, signal: AbortSignal.timeout(20000) };
  const call = async (name, input) => {
    const tool = launch.tools.find((t) => t.name === name);
    const output = await tool.execute(tool.input.parse(input), context);
    assert.ok(!output.isError, output.text);
    return JSON.parse(output.text);
  };
  const overview = await call('session_reference_read', { reference: selected.token });
  assert.ok(overview.entries.length > 0);
  assert.equal(overview.source.agentId, selected.ref.agent);
  const first = overview.entries[0];
  const detail = await call('session_reference_read', {
    reference: selected.token,
    view: 'entry',
    entrySeq: first.seq,
  });
  assert.ok(detail.entries[0].text.startsWith(first.text));
  let olderCount = 0;
  if (overview.nextBeforeSeq !== null) {
    const older = await call('session_reference_read', {
      reference: selected.token,
      view: 'page',
      beforeSeq: overview.nextBeforeSeq,
    });
    assert.ok(older.entries.every((e) => e.seq < overview.nextBeforeSeq));
    olderCount = older.entries.length;
  }
  const query = first.text.trim().slice(0, 24);
  const found = await call('session_reference_search', { reference: selected.token, query });
  assert.ok(
    found.matches.some((m) => m.seq === first.seq),
    'Recent excerpt must be searchable',
  );
  const wrong = Buffer.from(JSON.stringify({ ...selected.ref, host: 'wrong-host' })).toString(
    'base64url',
  );
  const rejected = await launch.tools[0].execute(
    launch.tools[0].input.parse({ reference: wrong }),
    context,
  );
  assert.equal(rejected.isError, true);
  console.log(
    JSON.stringify(
      {
        result: 'passed',
        serverId: info.serverId,
        daemonVersion: info.version,
        candidates: catalog.items.length,
        projects: projects.projects.length,
        checkedOtherProject: Boolean(other),
        checkedWorkspaceTitle: Boolean(placement?.workspaceName),
        checkedArchived: sourceSummary.archived,
        currentWorkspaceResults: ranked.items.filter((item) => item.workspaceMatch === 'workspace')
          .length,
        directoryResults: ranked.items.filter((item) => item.workspaceMatch === 'directory').length,
        otherWorkspaceResults: ranked.items.filter((item) => item.workspaceMatch === 'other')
          .length,
        localAttachmentResults: contextual.items.filter(
          (item) => item.details?.workspaceMatch !== 'other',
        ).length,
        sourceAgentId: selected.ref.agent,
        attachmentChars: selected.item.text.length,
        previewPrompts: preview.prompts.length,
        conversationsScanned: searched,
        overviewEntries: overview.entries.length,
        overviewChars: overview.entries.reduce((n, e) => n + e.text.length, 0),
        olderEntries: olderCount,
        searchMatches: found.matches.length,
        registeredTools: launch.tools.length,
        modelMessagesSent: 0,
        agentsCreated: 0,
        evidence:
          'Installed search RPC plus local compiled tool handlers against live SDK history; not a provider-driven tool call.',
      },
      null,
      2,
    ),
  );
} finally {
  cleanup?.();
  await api?.dispose();
  await client.close();
}
