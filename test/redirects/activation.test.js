import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';
import { startOrigin } from '@foliwake/origin/server';
import { createSiteContext } from '../../dist/sites/context.js';
import { redirectDelivery } from '../../dist/sites/redirect-delivery.js';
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
  assert.equal((await publisher.preview()).code, 'PUBLISH_REDIRECTS_UNSUPPORTED');
  set({ preview: [preview.url], live: [live.url, wrong.url] });
  const id = committed(await publisher.preview());
  assert.equal((await preview.get('/old')).status, 401);
  const publish = () => publisher.publish({ pages: ['new'], includeRedirects: true, expect: { preview: id } });
  assert.equal((await publish()).code, 'PUBLISH_REDIRECTS_UNSUPPORTED');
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
  assert.equal(await check('live'), false);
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
