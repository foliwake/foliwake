import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { createSitesOrigin, startOrigin } from '@foliwake/origin/server';
import { createSiteContext } from '../../dist/sites/context.js';
import { createDispatch } from '../../dist/server/one-port/dispatch.js';
import { createPreviewGate } from '../../dist/server/one-port/preview-gate.js';
import { forChannel, servedSite } from '../../dist/server/origin-sites.js';
import { redirectDelivery, registerRedirectListener } from '../../dist/sites/redirect-delivery.js';
import { createRemoteDevServer } from '../../dist/server/remote-dev.js';
import { cleanupAll, dbIn } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';
import { requester } from './origin.js';

after(cleanupAll);

function inventory(t) {
  const old = process.env.FOLIWAKE_REDIRECT_ORIGINS;
  t.after(() => {
    if (old === undefined) delete process.env.FOLIWAKE_REDIRECT_ORIGINS;
    else process.env.FOLIWAKE_REDIRECT_ORIGINS = old;
  });
  return (channels) => {
    process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: channels });
  };
}

async function listen(t, store, options = {}) {
  const server = await startOrigin({ store, port: 0, ...options });
  const get = requester(t, server);
  return { url: 'http://127.0.0.1:' + server.address().port, get };
}

test('the site publisher checks every origin including a protected preview before switching refs', async (t) => {
  const { cwd, store } = await workspace(t);
  const contentRoot = path.join(cwd, 'content');
  const site = {
    id: 'local',
    codeRoot: cwd,
    contentRoot,
    dbPath: dbIn(cwd, 'configured.sqlite'),
    stateDir: path.join(cwd, '.foliwake'),
    storageTarget: 'test',
    sources: [{ id: 'content', plugin: 'local-markdown', settings: { root: contentRoot } }],
    cache: {},
  };
  const context = await createSiteContext(site, { store, purger: null });
  t.after(() => context.close());
  const publisher = await context.openPublisher({ requireBinding: false });
  const set = inventory(t);
  const preview = await listen(t, store, { channel: 'preview', authToken: 'protected' });
  const live = await listen(t, store);
  const wrong = await listen(t, store, { site: 'other' });
  set({});
  const blocked = await publisher.preview();
  committed(blocked);
  assert.equal(blocked.redirects.accepted, false);
  assert.match(blocked.redirects.message, /preview listener/);
  set({ preview: [preview.url], live: [live.url, wrong.url] });
  const id = committed(await publisher.preview());
  assert.equal((await preview.get('/old')).status, 401);
  const publish = () => publisher.publish({ pages: ['new'], includeRedirects: true, expect: { preview: id } });
  const combined = await publish();
  committed(combined);
  assert.equal(combined.redirects.accepted, false);
  assert.equal((await live.get('/new')).status, 200);
  const only = await publisher.publish({ pages: [], includeRedirects: true, expect: { preview: id } });
  assert.equal(only.code, 'PUBLISH_REDIRECTS_UNSUPPORTED');
  assert.equal((await live.get('/old')).status, 404);
  set({ preview: [preview.url], live: [live.url] });
  committed(await publish());
  assert.equal((await live.get('/old')).status, 301);
});

test('a Worker needs a compatible broker and a configured reserve must answer too', async (t) => {
  const { store } = await workspace(t);
  const set = inventory(t);
  const check = redirectDelivery({ id: 'local', cache: { several: { cloudflare: {}, varnish: true } } });
  let ready = false;
  const access = { verifyToken: async () => false, redirect: async () => null, redirectReady: async () => ready };
  const worker = await listen(t, store, { access });
  const reserve = await listen(t, store);
  set({ live: [worker.url, reserve.url] });
  assert.equal(await check('live'), false);
  ready = true;
  assert.equal(await check('live'), true);
  set({ live: [worker.url] });
  assert.equal(await check('live'), false);
  set({ live: [reserve.url] });
  let message;
  assert.equal(await check('live', (text) => (message = text)), false);
  assert.match(message, /Cloudflare Worker URL.*FOLIWAKE_REDIRECT_ORIGINS.*local.*live/);
});

test('remote dev preserves a release move and fragment on loopback, and forwards a 410', async (t) => {
  const { cwd, store, publisher, table, publish } = await workspace(t);
  await table('/old,/new#more,308\n/gone,,410');
  committed(await publish(committed(await publisher.preview()), ['new']));
  const remote = await listen(t, store);
  const target = { origin: remote.url, channel: 'live', from: 'test', auth: null };
  const server = createRemoteDevServer({ cwd, target, authorization: null, log() {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = requester(t, server);
  const answer = await get('/old?x=1');
  assert.equal(answer.status, 308);
  assert.equal(answer.headers.location, '/new?x=1#more');
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.equal((await get('/gone')).status, 410);
});

test('the one-port listener probes the current hosts through the preview gate without a setting', async (t) => {
  inventory(t);
  delete process.env.FOLIWAKE_REDIRECT_ORIGINS;
  const { cwd, store } = await workspace(t);
  const site = {
    id: 'local',
    configFile: path.join(cwd, 'project.json'),
    cache: {},
    liveHosts: ['paper.example.com', 'news.example.com'],
    previewBaseHost: 'paper.preview.example.com',
    previewToken: 'preview-token-0123456789abcdef0123456789',
  };
  const served = [servedSite(site, store)];
  const seen = [];
  const origins = {};
  for (const channel of ['preview', 'live']) {
    const listener = createSitesOrigin({ channel, sites: forChannel(served, channel) });
    await listener.verifyBindings();
    origins[channel] = (req, res) => listener.emit('request', req, res);
  }
  const table = { previewDomain: 'preview.example.com', adminHost: 'admin.example.com' };
  const gate = createPreviewGate({
    ...table,
    auth: () => null,
    publicOrigin: 'http://admin.example.com',
    scheme: 'http',
    previewSite: async () => site,
  });
  const dispatch = createDispatch({ origins, gate }, table);
  const server = http.createServer((req, res) => {
    res.on('finish', () => seen.push([req.headers.host, res.statusCode, req.headers.authorization]));
    return dispatch(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  requester(t, server);
  t.after(registerRedirectListener(site.configFile, server.address()));
  const check = redirectDelivery(site);
  assert.equal(await check('preview'), true);
  process.env.FOLIWAKE_REDIRECT_ORIGINS = ''; // Compose passes an empty setting by default.
  assert.equal(await check('live'), true);
  assert.deepEqual(seen.sort(), [
    ['news.example.com', 204, undefined],
    ['paper.example.com', 204, undefined],
    ['paper.preview.example.com', 401, undefined],
  ]);
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: { live: ['invalid'] } });
  assert.equal(await check('live'), false);
});

test('a missing Worker is reported on emergency operations without probing it', async (t) => {
  const { store, publisher, publish, page, cwd } = await workspace(t);
  const first = committed(await publish(committed(await publisher.preview()), ['new']));
  await page('extra');
  await page('new', 'Updated');
  committed(await publisher.publish({ pages: ['new', 'extra'] }));
  inventory(t)({});
  const site = {
    id: 'local',
    codeRoot: cwd,
    contentRoot: path.join(cwd, 'content'),
    dbPath: dbIn(cwd, 'emergency.sqlite'),
    stateDir: path.join(cwd, '.foliwake'),
    storageTarget: 'test',
    sources: [],
    cache: { provider: 'cloudflare' },
  };
  const context = await createSiteContext(site, { store, purger: null });
  t.after(() => context.close());
  const emergency = await context.openPublisher({ requireBinding: false });
  const removed = await emergency.unpublish({ pages: ['extra'] });
  committed(removed);
  assert.match(removed.redirects.message, /Cloudflare Worker URL/);
  const restored = await emergency.rollback({ to: first });
  committed(restored);
  assert.match(restored.redirects.message, /Cloudflare Worker URL/);
});
