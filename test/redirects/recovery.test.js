import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { redirectKey } from '@foliwake/release-formats/redirect-object';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { cleanupAll, makeWorkspace, open, readJson } from '../publish/helpers.js';
import { committed, seed, workspace } from './publisher.js';
import { createPurgerSet } from '../../dist/cdn/purger.js';
import { writePage } from '../sources/helpers.js';
import { origin } from './origin.js';

after(cleanupAll);

async function interrupt(cwd, event) {
  const store = createFilesystemStore({ root: path.join(cwd, 'objects') });
  await seed(store, cwd);
  const root = path.join(cwd, 'content');
  await writePage(root, 'new.md', { id: 'new', title: 'New', pagePath: '/new' });
  const table = path.join(root, 'moves.csv');
  await writeFile(table, 'Source,Destination\n/old,/new');
  const publisher = await open(cwd, store, { redirects: { supportsFormat: async () => true }, purger: null });
  const preview = committed(await publisher.preview());
  publisher.close();
  store.close();
  const child = fileURLToPath(new URL('crash.mjs', import.meta.url));
  const out = spawnSync(process.execPath, [child, cwd, preview, event], { timeout: 30000, encoding: 'utf8' });
  assert.equal(out.status, 78, out.stderr);
  await writeFile(table, 'Source,Destination\n/later,/new');
}

for (const [event, ready] of [
  ['beforeCas', true],
  ['afterCas', true],
  ['beforeCas', false],
]) {
  test(`restart after ${event}, delivery ready = ${ready}: use prepared bytes and the durable purge`, async (t) => {
    const cwd = await makeWorkspace({ git: false, content: false });
    await interrupt(cwd, event);
    const store = createFilesystemStore({ root: path.join(cwd, 'objects') });
    const sent = [];
    const purger = {
      kind: 'cloudflare',
      target: 'cloudflare zone test',
      singlePurge: true,
      async purge(request) {
        sent.push(request.urls);
      },
    };
    const checked = [];
    const supportsFormat = async (channel) => {
      checked.push(channel);
      return ready;
    };
    const publisher = await open(cwd, store, { redirects: { supportsFormat }, purger });
    t.after(() => {
      publisher.close();
      store.close();
    });
    const { operations } = await publisher.recover();
    assert.deepEqual(operations[0].accepted, { pages: true, redirects: ready });
    if (!ready) assert.equal(operations[0].redirects.accepted, false);
    const get = await origin(t, store);
    assert.equal((await get('/old')).status, ready ? 301 : 404);
    assert.equal((await get('/later')).status, 404);
    assert.equal((await get('/new')).status, 200);
    assert.deepEqual(checked, event === 'beforeCas' ? ['live'] : []);
    assert.equal(sent.filter((urls) => urls.includes('/old') && urls.includes('/old/')).length, ready ? 1 : 0);
    await publisher.recover();
    assert.equal(sent.filter((urls) => urls.includes('/old')).length, ready ? 1 : 0);
  });
}

test('recovery cannot activate a redirect object damaged after preparation', async (t) => {
  const cwd = await makeWorkspace({ git: false, content: false });
  await interrupt(cwd, 'beforeCas');
  const store = createFilesystemStore({ root: path.join(cwd, 'objects') });
  t.after(() => store.close());
  const ref = await readJson(store, 'refs/preview.json');
  const reviewed = await readJson(store, 'preview/site-releases/' + ref.site_release + '.json');
  const key = redirectKey(reviewed.redirects.digest);
  const object = await store.get(key);
  assert.equal(object.status, 'ok');
  await store.putIfMatch(key, Buffer.from('damaged'), object.token);
  const publisher = await open(cwd, store, { redirects: { supportsFormat: async () => true }, purger: null });
  t.after(() => publisher.close());
  await publisher.recover();
  const get = await origin(t, store);
  assert.equal((await get('/old')).status, 404);
  assert.equal((await get('/new')).status, 200);
  assert.equal((await readJson(store, 'refs/live.json')).generation, 2);
});

class Stopped extends Error {}

const cacheOf = (kind, target, singlePurge = false) => ({ kind, target, singlePurge, purge: async () => {} });
const VARNISH = cacheOf('varnish', 'varnish http://v');
const CLOUDFLARE = cacheOf('cloudflare', 'cloudflare zone z', true);

/** A publication with redirects that stops before its write of live. `before` runs while the site still works. */
async function stoppedPublication(t, options, before = async () => {}) {
  let isArmed = false;
  const beforeCas = () => {
    if (isArmed) throw new Stopped();
  };
  const site = await workspace(t, async () => true, { ...options, hooks: { beforeCas } });
  await before(site);
  const preview = committed(await site.publisher.preview());
  isArmed = true;
  await assert.rejects(site.publish(preview, ['new']), Stopped);
  isArmed = false;
  return site;
}

for (const [ready, owed] of [
  [false, ['cloudflare zone z']],
  [true, ['cloudflare zone z', 'varnish http://v']],
]) {
  const what = ready
    ? 'the same write sent again keeps its caches'
    : 'a write prepared again is owed to the caches of now';
  test(`${what}: both configured before, Cloudflare alone at recovery`, async (t) => {
    const both = createPurgerSet([VARNISH, CLOUDFLARE]);
    const { cwd, store } = await stoppedPublication(t, { purger: both, settleDelayMs: 0 });
    const redirects = { supportsFormat: async () => ready };
    const recovering = await open(cwd, store, { redirects, purger: CLOUDFLARE, settleDelayMs: 0 });
    t.after(() => recovering.close());
    const { operations } = await recovering.recover();
    const { operationId } = operations[0];
    await recovering.runInvalidations();
    const targets = recovering.invalidations(operationId).map((row) => row.target);
    assert.deepEqual([...new Set(targets)].sort(), owed);
    const { state } = (await recovering.status()).operations.find((o) => o.operation_id === operationId);
    assert.equal(state, ready ? 'invalidation_pending' : 'done', 'a cache of before is owed only its own write');
  });
}

test('status says of an open write of live that it brings redirects, also when its page is live already', async (t) => {
  const publishPage = async ({ publisher }) => committed(await publisher.publish({ pages: ['new'] }));
  const { publisher, release } = await stoppedPublication(t, {}, publishPage);
  const before = await release();
  const open = (await publisher.status()).operations.find((o) => o.state === 'commit_pending');
  assert.deepEqual([open.pages, open.redirects], [['new'], true]);
  await publisher.recover();
  const after = await release();
  assert.equal(after.sr.content_release, before.sr.content_release, 'the redirect is all that changed');
  assert.equal(after.rules.get('/old').status, 301);
  const settled = (await publisher.status()).operations.find((o) => o.operation_id === open.operation_id);
  assert.equal('redirects' in settled, false, 'nothing is open any more');
});

test('status does not say it of an open write that leaves the redirects as they are', async (t) => {
  const publishAll = async ({ publisher, publish, page }) => {
    committed(await publish(committed(await publisher.preview()), ['new']));
    await page('new', 'Another title');
  };
  const { publisher } = await stoppedPublication(t, {}, publishAll);
  const open = (await publisher.status()).operations.find((o) => o.state === 'commit_pending');
  assert.equal('redirects' in open, false);
});
