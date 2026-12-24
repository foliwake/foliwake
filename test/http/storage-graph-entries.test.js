// `sites.storageGraph` through both HTTP ways in, `foliwake api serve` and the dashboard's server, over a real S3
// adapter and a store that can be slow or hang: who may ask, the limits nobody may raise over HTTP, batches, a client
// that goes away, and a site whose build is still draining. The same cases run against each entry.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { loadProjectConfig } from '../../dist/sites/config.js';
import { folderSite, signIn, startAdmin, tempProject, writeConfig } from '../admin/helpers.js';
import { OWNER as API_OWNER, keyFor, startTestApi } from './helpers.js';
import { SITE_ID, copy, makeSite, page } from '../inspect/graph-site.js';
import { startS3Server } from '../inspect/s3-server.js';

const MEDIA = Array.from({ length: 60 }, (_, i) => copy(100 + i));
const RELEASES = [{ '/start': page('start', { bodyOf: 1, media: MEDIA }), '/maps': page('maps', { bodyOf: 2 }) }];
const ASK = { site: SITE_ID, pages: [{ id: 'start' }] };

/** A configured site on an S3 server of its own, bound and published. */
async function siteOnS3() {
  const s3 = await startS3Server();
  const project = await tempProject([SITE_ID]);
  const entry = folderSite(SITE_ID, { endpoint: s3.endpoint, bucket: s3.bucket });
  await writeConfig(project.file, { version: 1, listeners: { livePort: 18480, previewPort: 18481 }, sites: [entry] });
  const site = (await loadProjectConfig({ file: project.file, env: process.env })).sites.get(SITE_ID);
  await makeSite(s3.store, path.join(project.dir, `state-${SITE_ID}`), {
    releases: RELEASES,
    target: site.storageTarget,
  });
  const close = async () => {
    await s3.close();
    await rm(project.dir, { recursive: true, force: true });
  };
  return { s3, project, site, close };
}

const INPUT = (input) => `?input=${encodeURIComponent(JSON.stringify(input))}`;

/** `ask(role)` answers a caller for that role: (path, { signal }) → { status, json }. */
async function apiEntry({ site }) {
  const runtime = {
    logDetail: () => {},
    sites: async () => [{ id: SITE_ID, org: 'acme-org', privateValues: { words: [] } }],
    siteSettings: async () => site,
  };
  const api = await startTestApi({
    runtime,
    setup: ({ store }) => {
      store.ensureOrganization('acme-org', 'Acme');
      store.setMembership('acme-org', store.accountByEmail(API_OWNER).id, { role: 'admin' });
    },
  });
  const { store } = api.auth.accounts;
  const member = (email, value) => {
    store.setMembership('acme-org', store.createAccount({ email }).id, value);
    return keyFor(api, email);
  };
  const keys = {
    admin: await keyFor(api),
    developer: await member('dev@example.com', { role: 'developer', live: true }),
    author: await member('author@example.com', { role: 'author' }),
    elsewhere: await member('other@example.com', { role: 'admin', sites: ['another-site'] }),
    extension: await keyFor(api, API_OWNER, 'foliwake-extension'),
  };
  return {
    headers: (role) => (role === null ? {} : { authorization: `Bearer ${keys[role]}` }),
    origin: api.base,
    close: () => api.close(),
  };
}

async function adminEntry({ project }) {
  const admin = await startAdmin(project.file);
  await admin.signInLink(); // makes the owner, who has installation authority
  const { store } = (await admin.openAuth()).accounts;
  const member = async (email, value) => {
    store.setMembership('default', store.createAccount({ email }).id, value);
    return signIn(admin, email);
  };
  const clients = {
    admin: await signIn(admin),
    developer: await member('dev@example.com', { role: 'developer', live: true }),
    author: await member('author@example.com', { role: 'author' }),
    elsewhere: await member('other@example.com', { role: 'admin', sites: ['another-site'] }),
  };
  const headers = (role) => {
    if (role === null) return {};
    return { cookie: clients[role].cookie, 'x-foliwake-csrf': clients[role].csrf, 'sec-fetch-site': 'same-origin' };
  };
  return { headers, origin: admin.origin, close: () => admin.stop() };
}

async function until(check, what) {
  for (const deadline = Date.now() + 10_000; !check();) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

for (const [name, open] of Object.entries({ 'foliwake api serve': apiEntry, 'the dashboard server': adminEntry })) {
  describe(`sites.storageGraph through ${name}`, () => {
    let made;
    let entry;
    before(async () => {
      made = await siteOnS3();
      entry = await open(made);
    });
    after(async () => {
      made?.s3.release();
      await entry?.close();
      await made?.close();
    });

    const call = async (role, route, signal) => {
      const response = await fetch(`${entry.origin}/api/rpc/${route}`, { headers: entry.headers(role), signal });
      return { status: response.status, json: await response.json() };
    };
    const graph = (role, input = ASK, signal) => call(role, `sites.storageGraph${INPUT(input)}`, signal);
    const codeOf = ({ json }) => json.error?.data?.coreError?.code ?? json.error?.code;

    test('an admin gets the graph; it names no bucket, endpoint or folder', async () => {
      const { status, json } = await graph('admin');
      assert.equal(status, 200, JSON.stringify(json));
      const { data } = json.result;
      assert.equal(data.schema, 'foliwake.storage-graph/1');
      assert.equal(data.coverage.presence.checkable, 61);
      assert.equal(data.coverage.presence.present, 61);
      const text = JSON.stringify(data);
      for (const hidden of [made.s3.bucket, made.s3.endpoint, made.project.dir])
        assert.ok(!text.includes(hidden), hidden);
    });

    test('everyone else is refused before the storage is touched', async () => {
      const reads = made.s3.log.length;
      const refusals = { developer: 'ROLE_FORBIDS', author: 'ROLE_FORBIDS', elsewhere: 'FORBIDDEN' };
      for (const [role, code] of Object.entries(refusals)) assert.equal(codeOf(await graph(role)), code, role);
      assert.equal((await graph(null)).status, 401);
      if (open === apiEntry) assert.equal(codeOf(await graph('extension')), 'KEY_FORBIDS');
      assert.equal(made.s3.log.length, reads);
    });

    test('nobody raises a limit over HTTP: neither limits nor pages, also not the owner of the installation', async () => {
      const reads = made.s3.log.length;
      assert.equal(codeOf(await graph('admin', { ...ASK, limits: { checks: 10_000 } })), 'INSPECT_LIMIT');
      const pages = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}` }));
      assert.equal(codeOf(await graph('admin', { ...ASK, pages })), 'INSPECT_LIMIT');
      assert.equal(codeOf(await graph('admin', { ...ASK, localOperator: true })), 'INVALID_INPUT');
      assert.equal(made.s3.log.length, reads);
    });

    test('a batch with it is refused; alone in a batch too', async () => {
      const input = (count) =>
        encodeURIComponent(JSON.stringify(Object.fromEntries([...Array(count)].map((_, i) => [i, ASK]))));
      const routes = [
        `sites.storageGraph,sites.storageGraph?batch=1&input=${input(2)}`,
        `sites.storageGraph?batch=1&input=${input(1)}`,
      ];
      const reads = made.s3.log.length;
      for (const route of routes) {
        const { json } = await call('admin', route);
        for (const one of json) assert.equal(one.error.data.coreError.code, 'INSPECT_NOT_BATCHABLE');
      }
      assert.equal(made.s3.log.length, reads);
    });

    test('the client goes away: no further store call, and the site can be asked again', async () => {
      made.s3.state.delay = (method) => (method === 'HEAD' ? 300 : 0);
      const gone = new AbortController();
      const before = made.s3.count('HEAD');
      const asked = graph('admin', { ...ASK, refresh: true }, gone.signal).catch((error) => error);
      await until(() => made.s3.count('HEAD') > before, 'the first check');
      gone.abort();
      assert.equal((await asked).name, 'AbortError');
      await new Promise((resolve) => setTimeout(resolve, 700));
      const sent = made.s3.count('HEAD');
      assert.ok(sent - before <= 16, `${sent - before} checks were sent for a client that left`);
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(made.s3.count('HEAD'), sent);
      made.s3.state.delay = () => 0;
      assert.equal((await graph('admin', { ...ASK, refresh: true })).status, 200);
    });

    test(
      'a store that hangs: an answer at the deadline, and the server goes on answering',
      { timeout: 60_000 },
      async () => {
        made.s3.state.delay = (method) => (method === 'HEAD' ? 'hang' : 0);
        const started = Date.now();
        const asked = graph('admin', { ...ASK, refresh: true });
        const other = await call('admin', `sites.access${INPUT({ site: SITE_ID })}`);
        assert.equal(other.status, 200);
        assert.equal(codeOf(await graph('admin', { ...ASK, refresh: true })), 'INSPECT_BUSY');
        const { json } = await asked;
        const took = Date.now() - started;
        assert.ok(took >= 9_000 && took < 20_000, `answered after ${took} ms`);
        const { presence } = json.result.data.coverage;
        assert.equal(presence.inFlightAtAnswer, 8);
        assert.equal(presence.unchecked, 53);
        assert.ok(json.result.data.nodes.every((node) => node.presence !== 'missing'));
        made.s3.state.delay = () => 0;
        made.s3.release();
      },
    );
  });
}
