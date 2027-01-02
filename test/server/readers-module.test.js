// FOLIWAKE_READERS: the module of a server that says who gets the full version of pages with closed blocks. A module
// that cannot be used stops the start; one that can gives each site a provider of its own.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { startOriginSet } from '../../dist/server/one-port/origins.js';
import { loadReaders } from '../../dist/server/one-port/readers.js';
import { SettingsError, serverSettings } from '../../dist/server/one-port/settings.js';
import { servedSite } from '../../dist/server/origin-sites.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { serverDatabaseFile } from '../../dist/sites/store/open.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { SECRETS, clubSite, preview, reviewed, write } from '../publish/club-site.js';
import { request } from '../publish/delivery-origins.js';
import { cleanupAll } from '../publish/helpers.js';
import { ensureOrganizations } from '../sites/sites-database-helpers.js';

const ADDRESSES = ['/quiz', '/quiz.plain.html'];
const HOST = 'club.localhost';

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-readers-'));
});
after(async () => {
  closeLocalStores();
  await rm(dir, { recursive: true, force: true });
  await cleanupAll();
});

let modules = 0;
/** A module with this source; each has a file of its own, since a process loads a file once. */
async function moduleOf(source) {
  const file = path.join(dir, `readers-${(modules += 1)}.mjs`);
  await writeFile(file, source);
  return file;
}

const MEMBERS = `
export const made = [];
export default (siteId) => {
  made.push(siteId);
  if (siteId === 'ordinary') return null;
  const validUntil = Date.now() + 3_600_000;
  const member = { kind: 'session', state: 'signed-in', rights: ['club.read'], validUntil };
  const guest = { kind: 'session', state: 'guest', rights: [], validUntil: null };
  return { read: async ({ headers }) => (headers.cookie === 'sid=member' ? member : guest) };
};
`;

test('the setting names a file by its absolute path; empty and unset mean none', () => {
  assert.equal(serverSettings({}).readersFile, null);
  assert.equal(serverSettings({ FOLIWAKE_READERS: '' }).readersFile, null);
  assert.equal(serverSettings({ FOLIWAKE_READERS: '/readers/provider.mjs' }).readersFile, '/readers/provider.mjs');
  for (const value of ['provider.mjs', './provider.mjs', 'https://example.com/provider.mjs']) {
    assert.throws(() => serverSettings({ FOLIWAKE_READERS: value }), /FOLIWAKE_READERS must be the absolute path/);
  }
});

test('without the setting no site has a provider', async () => {
  assert.equal((await loadReaders(null))('club'), null);
});

test('a module that cannot be loaded, or gives something else, is a wrong setting', async () => {
  const refused = (file, message) =>
    assert.rejects(loadReaders(file), (error) => error instanceof SettingsError && message.test(error.message));
  await refused(path.join(dir, 'missing.mjs'), /cannot be loaded/);
  await refused(await moduleOf('export default {'), /cannot be loaded/);
  await refused(await moduleOf("throw new Error('no key')"), /cannot be loaded: no key/);
  await refused(await moduleOf('export const read = () => {};'), /must export a default function/);
  for (const given of ['undefined', 'true', '{}', '{ read: true }', 'async () => ({})']) {
    const readersOf = await loadReaders(await moduleOf(`export default () => (${given});`));
    assert.throws(() => readersOf('club'), /must give a provider with `read`, or null, for club/, given);
  }
  const failing = await loadReaders(await moduleOf("export default () => { throw new Error('no key'); };"));
  assert.throws(() => failing('club'), /failed for the site club: no key/);
});

test('each site gets one provider, which stays the same until the server restarts', async () => {
  const file = await moduleOf(MEMBERS);
  const readersOf = await loadReaders(file);
  assert.equal(readersOf('club'), readersOf('club'));
  assert.notEqual(readersOf('club'), readersOf('other'));
  assert.equal(readersOf('ordinary'), null);
  assert.equal(readersOf('ordinary'), null);
  const { made } = await import(pathToFileURL(file).href);
  assert.deepEqual(made, ['club', 'other', 'ordinary']);
});

/** The folder of a server, and `storageOf`: a bucket in it with the club's releases, where the quiz page is live. */
async function clubServer(t) {
  const club = await clubSite(t);
  await write(club, {});
  await reviewed(club, await preview(club));
  const folder = await mkdtemp(path.join(dir, 'server-'));
  const storageOf = async (bucket) => {
    const storage = { endpoint: pathToFileURL(path.join(folder, 'storage')).href, bucket };
    const store = openStore({ ...storage, region: 'us-east-1', accessKeyId: 'x', secretAccessKey: 'x' });
    await ensureBucket(store);
    for (const key of club.store.keys()) {
      const { body, contentType } = await club.store.get(key);
      await store.putCreateOnly(key, body, contentType);
    }
    return storage;
  };
  return { storageOf, configFile: path.join(folder, 'foliwake.config.json') };
}

/** The entry of a site with these releases. */
function siteOn(storage, id, host) {
  const source = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } };
  const code = { root: './club', repository: null };
  const hosts = { liveHosts: [host], previewBaseHost: `preview.${host}` };
  return { id, code, sources: [source], stateDir: `./state-${id}`, storage, ...hosts };
}

/** A server's configuration whose one site has the club's releases. */
async function configuredClub(t) {
  const { storageOf, configFile } = await clubServer(t);
  const site = siteOn(await storageOf('club'), 'local', HOST);
  await writeFile(configFile, JSON.stringify({ version: 1, sites: [site] }));
  return configFile;
}

test('the live sites of `foliwake server` ask the module; its previews do not', { timeout: 60_000 }, async (t) => {
  const configFile = await configuredClub(t);
  const isFull = ({ text }) => SECRETS.some((secret) => text.includes(secret));
  const readersFile = await moduleOf(MEMBERS);
  for (const [options, opens] of [
    [{ readersFile }, true],
    [{}, false],
  ]) {
    const origins = await startOriginSet({ configFile, log() {}, ...options });
    const server = http.createServer((req, res) => {
      const channel = req.headers.host.startsWith('preview.') ? 'preview' : 'live';
      origins[channel](req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const ask = (route, headers) => request(server.address().port, route, { headers });
      for (const address of ADDRESSES) {
        const guest = await ask(address, { Host: HOST });
        assert.deepEqual([guest.status, isFull(guest)], [200, false]);
        const member = await ask(address, { Host: HOST, Cookie: 'sid=member' });
        assert.deepEqual([member.status, isFull(member)], [200, opens], address);
        const shown = await ask(address, { Host: `preview.${HOST}`, Cookie: 'sid=member' });
        assert.deepEqual([shown.status, isFull(shown)], [200, false], 'a preview without a password');
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
      origins.close();
    }
  }
});

async function until(check, what) {
  const end = Date.now() + 20_000;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out: ${what()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const KEEPERS = `
export const made = [];
export default (siteId) => {
  made.push(siteId);
  if (siteId === 'broken') return {};
  const validUntil = Date.now() + 3_600_000;
  const member = { kind: 'session', state: 'signed-in', rights: ['club.read'], validUntil };
  const guest = { kind: 'session', state: 'guest', rights: [], validUntil: null };
  return { read: async ({ site, headers }) => (headers.cookie === 'sid=' + site ? member : guest) };
};
`;

/** A server whose sites are in its database: `add` writes one as the dashboard does, while the server runs. */
async function runningServer(t, readersFile) {
  const { storageOf, configFile } = await clubServer(t);
  await writeFile(configFile, JSON.stringify({ version: 1, siteStore: { kind: 'sqlite' } }));
  await ensureOrganizations(serverDatabaseFile(configFile), ['default']);
  const sites = new SqliteSiteStore(serverDatabaseFile(configFile));
  t.after(() => sites.close());
  const add = async (id, host) => {
    const writes = [{ id, entry: siteOn(await storageOf(id), id, host), expect: { absent: true } }];
    return writeSites({ configFile, store: sites, writes, actor: 'test', action: 'create', env: {} });
  };
  const logged = [];
  const origins = await startOriginSet({ configFile, log: (line) => logged.push(line), readersFile });
  const server = http.createServer((req, res) => origins.live(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    origins.close();
  });
  const ask = (Host, Cookie) => request(server.address().port, '/quiz', { headers: { Host, Cookie } });
  const said = (pattern) =>
    until(
      () => pattern.test(logged.join('\n')),
      () => `${pattern} in ${logged.join('\n')}`,
    );
  return { add, ask, said };
}

test('a site added to a running server gets its provider; a list with an unusable one is not served', async (t) => {
  const file = await moduleOf(KEEPERS);
  const { add, ask, said } = await runningServer(t, file);
  const isFull = async (host, cookie) => {
    const { status, text } = await ask(host, cookie);
    assert.equal(status, 200, host);
    return SECRETS.some((secret) => text.includes(secret));
  };
  await add('first', 'first.localhost');
  await said(/now serving revision \d+: first$/m);
  assert.equal(await isFull('first.localhost', 'sid=first'), true);

  await add('second', 'second.localhost');
  await said(/now serving revision \d+: first, second$/m);
  const asBefore = async () => {
    for (const site of ['first', 'second']) {
      const other = site === 'first' ? 'second' : 'first';
      assert.equal(await isFull(`${site}.localhost`, `sid=${site}`), true, site);
      assert.equal(await isFull(`${site}.localhost`, `sid=${other}`), false, 'a session of the other site');
    }
  };
  await asBefore();

  await add('broken', 'broken.localhost');
  await said(/is not served \(FOLIWAKE_READERS: .* or null, for broken\.\); the previous sites stay\./);
  assert.equal((await ask('broken.localhost', 'sid=broken')).status, 404);
  await asBefore();
  const { made } = await import(pathToFileURL(file).href);
  assert.deepEqual(made, ['first', 'second', 'broken'], 'a site keeps its provider when the list is replaced');
});

test('a server does not start on a module that gives its site no provider it can use', async (t) => {
  const configFile = await configuredClub(t);
  const start = (readersFile) => startOriginSet({ configFile, log() {}, readersFile });
  await assert.rejects(start(path.join(dir, 'missing.mjs')), SettingsError);
  await assert.rejects(start(await moduleOf('export default () => ({});')), SettingsError);
});

test('a served site has no provider unless it is given one', () => {
  const site = { id: 'club', liveHosts: [HOST], previewBaseHost: null };
  assert.equal(servedSite(site, {}).readers, null);
});
