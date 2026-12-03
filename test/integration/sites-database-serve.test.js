// The origin follows the site database: `serve`
// starts on a server with no sites yet, and serves a site added, then a host
// added to it, by another process, without a restart. Unknown hosts stay 404.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSitesOrigin } from '@foliwake/origin/server';
import { writeSites } from '../../dist/sites/site-writes.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { serverDatabaseFile } from '../../dist/sites/store/open.js';
import { ensureOrganizations } from '../sites/sites-database-helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src/cli/foliwake.js');
const stops = [];
after(async () => {
  for (const stop of stops) await stop();
});

const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const get = (port, host) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: '/', headers: { host } }, (res) => {
    let body = '';
    res.on('data', (d) => (body += d));
    res.on('end', () => resolve({ status: res.statusCode, body, site: res.headers['x-foliwake-site'] }));
  }).on('error', reject);
});

async function until(check, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const site = (id, extra = {}) => ({ id, code: { root: `./${id}/code`, repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}/content` } }], storage: { endpoint: 'http://127.0.0.1:1', bucket: `foliwake-test-${id}` }, stateDir: `./${id}/state`, ...extra });

test('serve: a site added, then a host added, are served right away (nudged), without a restart', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-sitesdb-serve-')));
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.localhost', previewDomain: 'preview.localhost', scheme: 'http' }, siteStore: { kind: 'sqlite' } }, null, 2)}\n`);
  const port = await freePort();
  const child = spawn(process.execPath, [CLI, 'serve', 'live', '--port', String(port), '--config', file], { env: { ...process.env, FOLIWAKE_SITES_RECONCILE_MS: '600000' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stderr.on('data', (d) => (out += d));
  child.stdout.on('data', (d) => (out += d));
  stops.push(() => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGTERM');
  }));
  await until(() => /changes are served without a restart/.test(out), 'serve to start');
  assert.equal((await get(port, 'news.live.localhost')).body, 'Unknown host\n');

  const store = new SqliteSiteStore(serverDatabaseFile(file));
  await ensureOrganizations(serverDatabaseFile(file), ['default']);
  // The safety check is 10 minutes away: what follows arrives by the writer's nudge.
  await writeSites({ configFile: file, store, writes: [{ id: 'news', entry: site('news'), expect: { absent: true } }], actor: 'test', action: 'create', env: {} });
  // The store of this site cannot be reached (port 1): it is routed, and gated at 503 until its binding is read.
  await until(async () => (await get(port, 'news.live.localhost')).status === 503, `news to be served (${out})`);
  assert.equal((await get(port, 'news.live.localhost')).site, 'news');
  assert.equal((await get(port, 'shop.example.test')).body, 'Unknown host\n');

  const current = await store.get('news');
  await writeSites({ configFile: file, store, writes: [{ id: 'news', entry: { ...current.entry, liveAliases: ['shop.example.test'] }, expect: { revision: current.revision } }], actor: 'test', action: 'update', env: {} });
  await until(async () => (await get(port, 'shop.example.test')).site === 'news', `the new host (${out})`);
  store.close();
  assert.match(out, /now serving revision 2: news/);
});

test('replaceSites: an unchanged site keeps its handler; a list the routing rules refuse leaves the served one', async () => {
  let bindingReads = 0;
  const fake = { get: async (key) => ((bindingReads += key === 'site.json' ? 1 : 0), { status: 'missing' }) };
  const origin = createSitesOrigin({ channel: 'live', sites: [], allowNoSites: true, log: () => {} });
  await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve));
  stops.push(() => new Promise((resolve) => origin.close(resolve)));
  const { port } = origin.address();
  assert.equal((await get(port, 'a.test')).body, 'Unknown host\n');
  origin.replaceSites([{ id: 'a', store: fake, liveHosts: ['a.test'] }]);
  assert.equal((await get(port, 'a.test')).site, 'a');
  assert.equal(bindingReads, 1);
  origin.replaceSites([{ id: 'a', store: fake, liveHosts: ['a.test'] }]);
  await get(port, 'a.test');
  assert.equal(bindingReads, 1, 'the same site keeps its verified binding gate (and its handler)');
  origin.replaceSites([{ id: 'a', store: fake, liveHosts: ['a.test', 'www.a.test'] }]);
  assert.equal((await get(port, 'www.a.test')).site, 'a');
  assert.equal(bindingReads, 2, 'a changed site is checked again');
  assert.throws(() => origin.replaceSites([{ id: 'a', store: fake, liveHosts: ['a.test'] }, { id: 'b', store: fake, liveHosts: ['a.test'] }]), /assigned to both/);
  assert.equal((await get(port, 'a.test')).site, 'a', 'the previous list is still served');
  origin.replaceSites([]);
  assert.equal((await get(port, 'a.test')).body, 'Unknown host\n');
});

test('a list the preview listener refuses changes the live listener neither', async () => {
  const { replaceOnEveryListener } = await import('../../dist/cli/process/serve.js');
  const fake = { get: async () => ({ status: 'missing' }) };
  const a = { id: 'a', store: fake, liveHosts: ['a.test'], previewBaseHost: 'a.preview.test', previewToken: null };
  const live = createSitesOrigin({ channel: 'live', sites: [a], log: () => {} });
  const preview = createSitesOrigin({ channel: 'preview', sites: [a], log: () => {} });
  await new Promise((resolve) => live.listen(0, '127.0.0.1', resolve));
  stops.push(() => new Promise((resolve) => live.close(resolve)));
  const { port } = live.address();
  // b has live hosts but no preview base host: live accepts it, preview refuses it.
  const b = { id: 'b', store: fake, liveHosts: ['b.test'], previewBaseHost: null, previewToken: null };
  assert.throws(() => replaceOnEveryListener([{ channel: 'live', server: live }, { channel: 'preview', server: preview }], [a, b]), /no preview base host/);
  assert.equal((await get(port, 'b.test')).body, 'Unknown host\n', 'live still serves the previous list');
  preview.close();
});
