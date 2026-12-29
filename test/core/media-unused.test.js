// The items that no page shows (`media.unused`, docs/contracts/media-catalog.md §11), over a real folder store, journal
// and core: of site `a` with pages that are really previewed and published, and of site `b` with releases written by
// hand, as large, as broken or as short-lived as a test needs them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';

import { CATALOG_KINDS, newItemId, openSiteCatalog } from '../../dist/catalog/index.js';
import { accessTestHooks, openMedia } from '../../dist/core/media/access.js';
import { unusedIn } from '../../dist/core/media/unused.js';
import { usesFor } from '../../dist/core/media/uses.js';
import { UNUSED_MAX } from '../../dist/core/media/uses-schemas.js';
import { openStore } from '../../dist/store/index.js';
import { page } from '../catalog/asset-site.js';
import { grantOf, mediaSites, newRequest, placed, png, refusedWith } from './media-site.js';

const T = { timeout: 180_000 };
const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};

let t;
let core;
/** Key → what the storage of site `b` answers instead: a JSON value, 'missing', or a function that is asked. */
const written = new Map();

const answeredOver =
  (store) =>
  async (key, ...more) => {
    const put = written.get(key);
    const value = typeof put === 'function' ? put() : put;
    if (value === undefined) return store.get(key, ...more);
    if (value === 'missing') return { status: 'missing' };
    return { status: 'ok', body: Buffer.from(JSON.stringify(value)), etag: '"x"' };
  };

before(async () => {
  t = await mediaSites({ sources: [SOURCE] });
  core = t.operator;
});
after(() => t?.close());
afterEach(() => {
  written.clear();
  accessTestHooks.refuses = undefined;
});

const wait = async (operation) => {
  const done = await core.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 });
  assert.equal(done.state, 'succeeded', JSON.stringify([done.error, done.result]));
};
async function push(pages) {
  const files = Object.entries(pages).map(([id, body]) => ({
    path: `${id}.md`,
    data: Buffer.from(page(id, body)).toString('base64'),
  }));
  const selected = (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
  await wait(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
}
const previewNow = async () => (await core.sites.status({ site: 'a' })).preview?.site_release ?? null;
const preview = async () =>
  wait(await core.channels.preview({ site: 'a', pages: null, expect: { preview: await previewNow() } }));
const publish = async (pages) =>
  wait(await core.channels.publish({ site: 'a', pages, expect: { preview: await previewNow() } }));
const create = async (at, colour, more = {}) => {
  const file = await t.upload('a', await png(60, 20, colour));
  return (await core.media.create({ site: 'a', request: newRequest(), path: at, file, ...more })).item;
};
const change = (item) => ({ site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev });

const unusedInA = () => t.author.media.unused({ site: 'a' });
/** The same of site `b`, whose storage answers what is `written`. */
async function unusedInB(filters = {}) {
  const ctx = { runtime: t.runtime, grant: grantOf('author') };
  const media = await openMedia(ctx, 'b', 'read');
  return unusedIn(ctx, { ...media, store: { get: answeredOver(media.store) } }, filters);
}
const pathsOf = ({ items }) => items.map((item) => item.path).sort();

let releases = 0;
/** Writes a release of site `b` by hand and names it: `shows`: page → the versions its entry binds. */
function release(channel, shows) {
  const prefix = channel === 'preview' ? 'preview/' : '';
  const id = `made-${(releases += 1)}`;
  const entries = Object.entries(shows).map(([at, versions]) => {
    const assets = { versions: Object.fromEntries(versions.map((version) => [version, {}])), uses: 'sha256:gone' };
    return [at, { page_id: at, body: 'x', metadata: { title: at, ...(versions.length > 0 ? { assets } : {}) } }];
  });
  written.set(`refs/${channel}.json`, { site_release: `sr-${id}` });
  written.set(`${prefix}site-releases/sr-${id}.json`, { content_release: `cr-${id}`, code_release: null });
  written.set(`${prefix}content-releases/cr-${id}.json`, { entries: Object.fromEntries(entries) });
  return { site: `sr-${id}`, content: `${prefix}content-releases/cr-${id}.json` };
}

test('items of real releases: in the preview, on live only, in an earlier version, and on no page', T, async () => {
  const first = await unusedInA();
  assert.deepEqual([first.live.state, first.live.pages], ['read', 0]);
  assert.deepEqual(first.preview, { state: 'none', release: null, pages: null });
  assert.deepEqual([first.complete, first.total, first.bytes, first.items], [true, 0, 0, []]);

  let earlier = await create('signs/earlier', '#aa1111');
  await create('signs/previewed', '#11aa11');
  const never = await create('signs/never', '#1111aa', { title: 'Never shown' });
  const pdf = await placed(t, 'papers/rules', Buffer.from('a paper'), { original: 'pdf' });
  await push({ home: 'Hello.', one: '![x](asset:signs/earlier)' });
  await preview();
  await publish(['one']);
  const file = await t.upload('a', await png(60, 24, '#aa1111'));
  earlier = (await core.media.addVersion({ ...change(earlier), file })).item;
  await push({ home: 'Hello.', one: 'No picture.', two: '![x](asset:signs/previewed)' });
  await preview();

  const answer = await unusedInA();
  assert.deepEqual(pathsOf(answer), ['papers/rules', 'signs/never'], 'live still shows version 1 of the replaced one');
  const status = await core.sites.status({ site: 'a' });
  assert.deepEqual(answer.live, { state: 'read', release: status.live.site_release, pages: 1 });
  assert.deepEqual([answer.preview.state, answer.preview.release], ['read', status.preview.site_release]);
  assert.ok(answer.catalog.revision > first.catalog.revision);
  const { current } = await core.media.get({ site: 'a', item: 'signs/never' });
  const [{ bytes, at }] = never.versions;
  const row = answer.items.find(({ path }) => path === 'signs/never');
  const texts = { kind: 'image', title: 'Never shown', original: null };
  assert.deepEqual(row, { id: never.id, path: 'signs/never', ...texts, current: { n: current, bytes, at } });
  const paper = answer.items.find(({ id }) => id === pdf.id);
  assert.deepEqual([paper.kind, paper.original], ['file', 'pdf']);
  assert.equal(answer.bytes, bytes + pdf.file.bytes);

  await core.media.trash(change(never));
  assert.deepEqual(pathsOf(await unusedInA()), ['papers/rules'], 'the trash is not looked at');
});

let ids;
/** `count` items of site `b`, past every upload. */
async function manyItems(count) {
  const { store: config, storageTarget, stateDir, dbPath } = await t.runtime.siteSettings('b');
  const catalog = openSiteCatalog({
    org: 'default',
    id: 'b',
    store: openStore(config),
    storageTarget,
    stateDir,
    dbPath,
  });
  const { class: ofImages } = CATALOG_KINDS.get('image');
  const changeOf = (i) => {
    const sha256 = i.toString(16).padStart(64, '0');
    const version = { sha256, ext: 'png', bytes: 10, class: ofImages };
    const id = newItemId({ org: 'default', site: 'b' });
    const at = `many/n${String(i).padStart(5, '0')}`;
    return { op: 'item.create', item: id, kind: 'image', path: at, title: i === 0 ? 'x'.repeat(201) : at, version };
  };
  const changes = Array.from({ length: count }, (_, i) => changeOf(i));
  for (let from = 0; from < count; from += 1000) {
    const some = changes.slice(from, from + 1000);
    await catalog.write((writer) => writer.commit({ id: newRequest(), by: 'test', changes: some }));
  }
  return changes.map(({ item }) => item);
}

test('a page of any kind counts, and any version; a uses record that is not there hides nothing', T, async () => {
  ids = await manyItems(UNUSED_MAX + 10);
  const [first, header, both] = ids;
  release('live', { '/parts/header': [`${header}@1`], '/both': [`${both}@1`, `${both}@7`] });
  release('preview', { '/plain': [], '/first': [`${first}@3`] });
  const answer = await unusedInB();
  assert.equal(answer.total, ids.length - 3);
  const told = new Set(answer.items.map(({ id }) => id));
  for (const id of [first, header, both]) assert.ok(!told.has(id));
});

test('more than one answer holds: the first of them, and how many there are', T, async () => {
  release('live', {});
  release('preview', {});
  const answer = await unusedInB();
  const { complete, total, bytes, items } = answer;
  assert.deepEqual([complete, total, bytes], [false, UNUSED_MAX + 10, (UNUSED_MAX + 10) * 10]);
  assert.equal(items.length, UNUSED_MAX);
  assert.equal(items[0].title, null, 'too long to tell');
  assert.ok(
    items.every((item, i) => i === 0 || items[i - 1].current.at <= item.current.at),
    'the oldest first',
  );
  assert.ok(JSON.stringify(answer).length < 2_000_000);
});

test('thousands of items and pages are told quickly', T, async (context) => {
  const pages = Object.fromEntries(ids.slice(0, 2000).map((id, i) => [`/p${i}`, [`${id}@1`]]));
  release('live', pages);
  release('preview', pages);
  const times = [];
  for (let turn = 0; turn < 3; turn += 1) {
    const since = performance.now();
    assert.equal((await unusedInB()).total, ids.length - 2000);
    times.push(Math.round(performance.now() - since));
  }
  context.diagnostic(`${ids.length} items, 2 × 2000 pages: ${times.join(', ')} ms`);
  assert.ok(Math.min(...times) < 3000, `${times}`);
});

test('the filters are those of a list', T, async () => {
  release('live', {});
  release('preview', {});
  assert.equal((await unusedInB({ folder: 'many' })).total, ids.length);
  assert.equal((await unusedInB({ folder: 'man' })).total, 0);
  assert.equal((await unusedInB({ kind: 'audio' })).total, 0);
  assert.equal((await unusedInB({ tags: ['old'] })).total, 0);
  const item = await t.author.media.get({ site: 'b', item: 'many/n00004' });
  await t.author.media.edit({ ...change(item), site: 'b', tags: ['old', 'signs'] });
  assert.deepEqual(pathsOf(await unusedInB({ tags: ['old'], kind: 'image' })), ['many/n00004']);
});

const GOOD = { page_id: 'good', body: 'x', metadata: {} };
const binds = (assets) => ({ '/good': GOOD, '/bad': { page_id: 'bad', body: 'x', metadata: { assets } } });
const ONE = `as_${'1'.repeat(20)}`;
const DAMAGED_ENTRIES = {
  'an entry that is none': { '/good': GOOD, '/bad': null },
  'an entry without a page': { '/good': GOOD, '/bad': { body: 'x', metadata: {} } },
  'an entry with an empty page ID': { '/bad': { ...GOOD, page_id: '' } },
  'two entries of one page': { '/good': GOOD, '/bad': GOOD },
  'an entry without metadata': { '/good': GOOD, '/bad': { page_id: 'bad', body: 'x' } },
  'bindings that are none': binds(null),
  'bindings without versions': binds({ uses: 'x' }),
  'versions that are a list': binds({ versions: [`${ONE}@1`] }),
  'bindings of no version': binds({ versions: {} }),
  'a version without a number': binds({ versions: { [ONE]: {} } }),
  'a version of no item': binds({ versions: { [`${ONE}@1`]: {}, 'other@1': {} } }),
};

const NOTHING = { complete: false, total: null, bytes: null, items: [] };

test('a release that cannot be read is named, and then no item is told', T, async () => {
  const damages = {
    'its pages are gone': (made) => written.set(made.content, 'missing'),
    'its pages are no list': (made) => written.set(made.content, { entries: null }),
    ...Object.fromEntries(
      Object.entries(DAMAGED_ENTRIES).map(([name, entries]) => [
        name,
        (made) => written.set(made.content, { entries }),
      ]),
    ),
    'the storage fails': (made) =>
      written.set(made.content, () => {
        throw new Error('down');
      }),
  };
  for (const [name, damage] of Object.entries(damages)) {
    for (const channel of ['live', 'preview']) {
      const other = channel === 'live' ? 'preview' : 'live';
      const good = release(other, { '/a': [] });
      const bad = release(channel, { '/a': [] });
      damage(bad);
      const { catalog, ...answer } = await unusedInB();
      assert.ok(catalog.revision > 0);
      const expected = {
        ...NOTHING,
        [channel]: { state: 'unread', release: bad.site, pages: null },
        [other]: { state: 'read', release: good.site, pages: 1 },
      };
      assert.deepEqual(answer, expected, `${channel}: ${name}`);
    }
  }
});

test('a ref that names no release is not a site without one', T, async () => {
  release('preview', {});
  for (const ref of [{}, null, [], { site_release: '' }, { site_release: 7 }]) {
    written.set('refs/live.json', ref);
    await assert.rejects(unusedInB(), /the ref of live names no release/, JSON.stringify(ref));
  }
});

test('where one item stands is not told from a damaged entry either', T, async () => {
  release('preview', {});
  const made = release('live', {});
  written.set(made.content, { entries: DAMAGED_ENTRIES['bindings without versions'] });
  const ctx = { runtime: t.runtime, grant: grantOf('author') };
  const media = await openMedia(ctx, 'b', 'read');
  const damaged = { ...media, store: { get: answeredOver(media.store) } };
  await assert.rejects(usesFor(ctx, damaged, 'many/n00007'), /unreadable item bindings/);
});

test('without a live release, without a preview, and without both', T, async () => {
  const [one] = ids;
  const none = { state: 'none', release: null, pages: null };
  release('preview', { '/a': [`${one}@1`] });
  written.set('refs/live.json', 'missing');
  const onlyPreview = await unusedInB();
  assert.deepEqual([onlyPreview.live, onlyPreview.total], [none, ids.length - 1]);
  release('live', { '/a': [`${one}@1`] });
  written.set('refs/preview.json', 'missing');
  const onlyLive = await unusedInB();
  assert.deepEqual([onlyLive.preview, onlyLive.total], [none, ids.length - 1]);
  written.set('refs/live.json', 'missing');
  const neither = await unusedInB();
  assert.deepEqual([neither.live, neither.preview, neither.total], [none, none, ids.length]);
});

test('a release that changes while it is read is read again; one that goes on changing is told', T, async () => {
  const [one, two] = ids;
  release('preview', {});
  const before = release('live', { '/a': [`${one}@1`] });
  const later = release('live', { '/a': [`${two}@1`] });
  let asked = 0;
  written.set('refs/live.json', () => ({ site_release: (asked += 1) === 1 ? before.site : later.site }));
  const answer = await unusedInB({ folder: 'many' });
  assert.deepEqual([answer.live.release, asked], [later.site, 3]);
  release('live', { '/a': [`${two}@1`] });
  written.set('refs/live.json', () => ({ site_release: (asked += 1) % 2 ? before.site : later.site }));
  const refused = await refusedWith(unusedInB());
  assert.deepEqual([refused.code, refused.retryable], ['MEDIA_SITE_CHANGING', true]);
});

test('an item the caller may not read is neither told nor counted', T, async () => {
  release('live', {});
  release('preview', {});
  accessTestHooks.refuses = ({ path }) => path !== 'many/n00007';
  const answer = await unusedInB();
  assert.deepEqual([pathsOf(answer), answer.total, answer.bytes], [['many/n00007'], 1, 10]);
});
