// The release view names the pages of the preview that show an older version of a file in Media, on a real
// `foliwake admin` over a real site: the dashboard offers «Update preview» for them, though no source has an edit.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { updatedPages } from '../../dist/admin/release-data-updated.js';
import { openStore } from '../../dist/store/index.js';
import { page } from '../catalog/asset-site.js';
import { mediaSites, newRequest, png } from '../core/media-site.js';
import { signIn, startAdmin } from './helpers.js';

const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};

let t;
let admin;
let client;
let core;
let arm;

const wait = (operation) =>
  core.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 }).then((done) => {
    assert.equal(done.state, 'succeeded', JSON.stringify([done.error, done.result]));
  });

async function push(pages) {
  const files = Object.entries(pages).map(([id, body]) => ({
    path: `${id}.md`,
    data: Buffer.from(page(id, body)).toString('base64'),
  }));
  const selected = (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
  await wait(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
}

async function preview() {
  const now = (await core.sites.status({ site: 'a' })).preview?.site_release ?? null;
  await wait(await core.channels.preview({ site: 'a', pages: null, expect: { preview: now } }));
}

async function release() {
  const answer = await client.get('/api/sites/a/release');
  assert.equal(answer.status, 200, answer.text);
  return answer.json;
}

before(async () => {
  t = await mediaSites({ ids: ['a'], sources: [SOURCE] });
  core = t.operator;
  const file = await t.upload('a', await png(60, 20, { r: 9, g: 9, b: 9 }));
  const input = { site: 'a', request: newRequest(), path: 'signals/arm', file, alt: 'An arm.' };
  arm = (await core.media.create(input)).item;
  await push({ home: 'Hello.', signs: '![](asset:signals/arm)' });
  await preview();
  admin = await startAdmin(t.project.file);
  client = await signIn(admin);
});
after(async () => {
  await admin?.stop();
  await t?.close();
});

test('a new version of a file marks the pages that show the older one; an updated preview clears them', async () => {
  assert.deepEqual((await release()).dataUpdated, []);
  const file = await t.upload('a', await png(50, 50, { r: 1, g: 200, b: 1 }));
  await core.media.addVersion({ site: 'a', request: newRequest(), item: `~${arm.id}`, rev: arm.rev, file });
  const { waiting, dataUpdated } = await release();
  assert.deepEqual([waiting, dataUpdated], [{ pages: 0, sources: [] }, ['signs']]);
  await preview();
  assert.deepEqual((await release()).dataUpdated, []);
});

test('a page that waits for its text already is not named twice', async () => {
  const file = await t.upload('a', await png(40, 40, { r: 1, g: 1, b: 200 }));
  const item = await core.media.get({ site: 'a', item: `~${arm.id}` });
  await core.media.addVersion({ site: 'a', request: newRequest(), item: `~${arm.id}`, rev: item.rev, file });
  await push({ home: 'Hello.', signs: 'Look: ![](asset:signals/arm)' });
  const { waiting, dataUpdated } = await release();
  assert.deepEqual([waiting, dataUpdated], [{ pages: 1, sources: ['content'] }, []]);
});

/** The site's store, counting what is read; `onRead` runs before each read. */
async function countedStore(onRead = () => {}) {
  const site = await t.runtime.siteSettings('a');
  const store = openStore(site.store);
  const reads = [];
  const counted = (kind) => async (key, options) => {
    reads.push(`${kind} ${key}`);
    onRead(reads.length);
    return store[kind](key, options);
  };
  const place = { kind: store.kind, root: store.root };
  return { site, reads, store: { ...place, get: counted('get'), head: counted('head') } };
}

const inTime = (signal = new AbortController().signal) => ({ signal, endsAt: performance.now() + 10_000 });

async function newVersion(colour) {
  const item = await core.media.get({ site: 'a', item: `~${arm.id}` });
  const file = await t.upload('a', await png(30, 30, colour));
  await core.media.addVersion({ site: 'a', request: newRequest(), item: `~${arm.id}`, rev: item.rev, file });
}

async function releasesNow() {
  const { preview, live } = await core.sites.status({ site: 'a' });
  return { preview: preview.site_release, live: live.site_release };
}

test('the first count reads the records, a repeated one only whether the catalog changed', async () => {
  await preview();
  const releases = await releasesNow();
  const { site, reads, store } = await countedStore();
  const count = () => updatedPages({ runtime: t.runtime, site, store }, releases, inTime());
  assert.deepEqual(await count(), []);
  assert.ok(reads.length > 1);
  reads.length = 0;
  assert.deepEqual(await count(), []);
  assert.equal(reads.length, 1, reads.join(', '));
  reads.length = 0;
  await newVersion({ r: 7, g: 7, b: 7 });
  assert.deepEqual(await count(), ['signs']);
  // The process has the state of the catalog: only its root is asked for, not the journal again.
  const ofCatalog = new Set(reads.filter((read) => read.includes(' catalog/')));
  assert.equal(ofCatalog.size, 1, [...ofCatalog].join(', '));
});

test('a count told while a record was missing is not kept: it is right again once the record is back', async () => {
  await preview();
  const releases = await releasesNow();
  const { site, reads, store } = await countedStore();
  const runtime = { ...t.runtime }; // nothing is kept for it yet
  const count = (reader) => updatedPages({ runtime, site, store: reader }, releases, inTime());
  const isUses = (key) => key.startsWith('bindings/v1/assets/uses/');
  const get = async (key, options) => (isUses(key) ? { status: 'missing' } : store.get(key, options));
  assert.deepEqual(await count({ ...store, get }), ['signs']);
  assert.deepEqual(await count(store), []);
  assert.ok(reads.some((read) => isUses(read.slice('get '.length))));
});

test('when the time is over no read begins any more, and the answer is «not known»; it is not kept', async () => {
  await preview();
  const releases = await releasesNow();
  const stop = new AbortController();
  const { site, reads, store } = await countedStore((count) => count === 2 && stop.abort());
  const runtime = { ...t.runtime }; // nothing is kept for it yet
  assert.equal(await updatedPages({ runtime, site, store }, releases, inTime(stop.signal)), null);
  const atTheEnd = reads.length;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual([atTheEnd, reads.length], [2, 2], reads.join(', '));
  const again = await countedStore();
  assert.deepEqual(await updatedPages({ runtime, site, store: again.store }, releases, inTime()), []);
});

test('a live page that no source has any more is not offered: the preview shows it as live has it', async () => {
  const { preview: reviewed } = await releasesNow();
  await wait(await core.channels.publish({ site: 'a', pages: ['home', 'signs'], expect: { preview: reviewed } }));
  await push({ home: 'Hello.' });
  await preview();
  const item = await core.media.get({ site: 'a', item: `~${arm.id}` });
  const file = await t.upload('a', await png(20, 20, { r: 3, g: 3, b: 3 }));
  await core.media.addVersion({ site: 'a', request: newRequest(), item: `~${arm.id}`, rev: item.rev, file });
  const marked = async () => (await core.pages.list({ site: 'a', filter: 'dataUpdated' })).pages.map(({ id }) => id);
  assert.deepEqual(await marked(), ['signs']);
  assert.deepEqual((await release()).dataUpdated, []);
  await preview();
  assert.deepEqual(await marked(), ['signs'], 'an update would not have changed it');
});
