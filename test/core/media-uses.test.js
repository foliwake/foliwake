// Where a picture stands (`media.uses`, docs/contracts/media-catalog.md §11): the pages of the live site and of the
// preview that show an item, with the version each shows, over a real folder store, journal and core.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { accessTestHooks } from '../../dist/core/media/access.js';
import { usesIn } from '../../dist/core/media/uses.js';
import { page } from '../catalog/asset-site.js';
import { grantOf, mediaSites, newRequest, png, refusedWith } from './media-site.js';

const T = { timeout: 180_000 };
const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};

let t;
let core;
let arm;
let never;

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
const preview = async (pages = null) =>
  wait(await core.channels.preview({ site: 'a', pages, expect: { preview: await previewNow() } }));
const publish = async (pages) =>
  wait(await core.channels.publish({ site: 'a', pages, expect: { preview: await previewNow() } }));
const uses = (item, who = t.author) => who.media.uses({ site: 'a', item });
const create = async (at, colour) => {
  const file = await t.upload('a', await png(60, 20, colour));
  return (await core.media.create({ site: 'a', request: newRequest(), path: at, file, alt: at })).item;
};
const change = (item) => ({ site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev });
/** Page → [the versions it shows live, in the preview]. */
const versionsOf = ({ pages }) => Object.fromEntries(pages.map((p) => [p.id, [p.live?.versions, p.preview?.versions]]));

const NONE = { pages: 0, versions: [] };
const SHOWS = '![](asset:signs/arm)';

before(async () => {
  t = await mediaSites({ sources: [SOURCE] });
  core = t.operator;
  arm = await create('signs/arm', '#aa1111');
  never = await create('signs/never', '#11aa11');
});
after(() => t?.close());

test('a site that was never previewed has no preview, and no page is claimed', T, async () => {
  const answer = await uses('signs/arm');
  assert.deepEqual(answer, { item: arm.id, current: 1, live: NONE, preview: null, total: 0, pages: [] });
});

test('the pages of the preview and of live, with title, path, link and version', T, async () => {
  await push({ home: 'Hello.', one: SHOWS, two: `${SHOWS}\n\n${SHOWS}` });
  await preview();
  await publish(['one']);
  const answer = await uses('signs/arm');
  assert.deepEqual(versionsOf(answer), { one: [[1], [1]], two: [undefined, [1]] });
  assert.deepEqual(
    [answer.live, answer.preview],
    [
      { pages: 1, versions: [{ n: 1, pages: 1 }] },
      { pages: 2, versions: [{ n: 1, pages: 2 }] },
    ],
  );
  const [one] = answer.pages;
  assert.deepEqual([one.title, one.path, one.shared, one.live.path], ['one', '/one', null, '/one']);
  const listed = (await core.pages.list({ site: 'a' })).pages.find(({ id }) => id === 'one');
  assert.deepEqual({ preview: one.preview.link, live: one.live.link }, listed.links, 'the links of the Pages screen');
});

test('after a replacement both still show the earlier version, until they are previewed and published', T, async () => {
  const file = await t.upload('a', await png(60, 24, '#aa1111'));
  arm = (await core.media.addVersion({ ...change(arm), file })).item;
  const replaced = await uses('signs/arm');
  assert.equal(replaced.current, 2);
  assert.deepEqual(versionsOf(replaced), { one: [[1], [1]], two: [undefined, [1]] });
  await preview(['one']);
  const some = await uses('signs/arm');
  assert.deepEqual(versionsOf(some), { one: [[1], [2]], two: [undefined, [1]] });
  assert.deepEqual(some.preview.versions, [
    { n: 2, pages: 1 },
    { n: 1, pages: 1 },
  ]);
  await preview();
  await publish(['one']);
  assert.deepEqual(versionsOf(await uses('signs/arm')), { one: [[2], [2]], two: [undefined, [2]] });
});

test('a renamed item is the same one, by its new name, its former one and its id', T, async () => {
  arm = (await core.media.move({ ...change(arm), to: 'signs/left-arm' })).item;
  const expected = { one: [[2], [2]], two: [undefined, [2]] };
  for (const name of ['signs/left-arm', 'signs/arm', `~${arm.id}`]) {
    assert.deepEqual(versionsOf(await uses(name)), expected, name);
  }
});

test('a page that was removed is no use any more, and one never previewed is not known', T, async () => {
  const { live } = await core.sites.status({ site: 'a' });
  await wait(await core.channels.unpublish({ site: 'a', pages: ['one'], expect: { live: live.site_release } }));
  await push({ home: 'Hello.', two: SHOWS, three: SHOWS });
  assert.deepEqual(versionsOf(await uses('signs/arm')), { one: [undefined, [2]], two: [undefined, [2]] });
  await preview();
  assert.deepEqual(versionsOf(await uses('signs/arm')), { three: [undefined, [2]], two: [undefined, [2]] });
});

test('an item no page shows', T, async () => {
  const { live, preview: shown, total, pages } = await uses(never.path);
  assert.deepEqual({ live, shown, total, pages }, { live: NONE, shown: NONE, total: 0, pages: [] });
});

test('an item the caller may not read is unknown, and no page is named', T, async () => {
  accessTestHooks.refuses = ({ path }) => path.startsWith('signs/');
  try {
    assert.equal((await refusedWith(uses(`~${arm.id}`))).code, 'MEDIA_ITEM_UNKNOWN');
  } finally {
    accessTestHooks.refuses = undefined;
  }
  assert.equal((await refusedWith(uses('signs/arm', t.as(grantOf('author', { sites: ['b'] }))))).code, 'FORBIDDEN');
  assert.equal((await refusedWith(t.author.media.uses({ site: 'b', item: `~${arm.id}` }))).code, 'MEDIA_ITEM_UNKNOWN');
});

const ITEM = { id: 'as_1', current: 3 };
const entry = (at, bound, { title = at, fields } = {}) => ({
  path: at,
  title,
  fields,
  bound: bound && { assets: { versions: Object.fromEntries(bound.map((key) => [key, {}])), uses: '' } },
});
const side = (entries) => ({ release: 'r', code: null, update: null, entries: new Map(Object.entries(entries)) });
const from = (sides) => ({
  preview: null,
  live: null,
  chrome: null,
  bases: { preview: 'https://preview.example.com', live: 'https://example.com' },
  scrub: (text) => text.replace('SECRET', '…'),
  ...sides,
});

test('a page the preview does not have, or that shows the item there no more, stands on the live site only', () => {
  const live = side({ gone: entry('/gone', ['as_1@2']), moved: entry('/moved', ['as_1@2']) });
  const preview = side({ moved: entry('/moved-on', null) });
  const answer = usesIn(ITEM, from({ live, preview }));
  assert.deepEqual(versionsOf(answer), { gone: [[2], undefined], moved: [[2], undefined] });
  assert.deepEqual([answer.preview.pages, answer.live.pages, answer.total], [0, 2, 2]);
});

test('a page may show two versions; the versions of another item are not counted', () => {
  const preview = side({ a: entry('/a', ['as_1@3', 'as_1@1', 'as_12@2']), b: entry('/b', ['as_12@1']) });
  const answer = usesIn(ITEM, from({ preview }));
  assert.deepEqual(versionsOf(answer), { a: [undefined, [1, 3]] });
  assert.deepEqual(answer.preview, {
    pages: 1,
    versions: [
      { n: 3, pages: 1 },
      { n: 1, pages: 1 },
    ],
  });
});

test('a header is named as one, and looked at on a page that shows it', () => {
  const chrome = { header: '/parts/header' };
  const entries = { h: entry('/parts/header', ['as_1@3'], { title: 'SECRET header' }), home: entry('/', null) };
  const [header] = usesIn(ITEM, from({ preview: side(entries), chrome })).pages;
  assert.deepEqual([header.shared, header.title], ['header', '… header']);
  assert.equal(header.preview.link, 'https://preview.example.com/');
});

test('at most 200 pages are named, all are counted', () => {
  const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`p${i}`, entry(`/p${i}`, ['as_1@2'])]));
  const answer = usesIn(ITEM, from({ live: side(many) }));
  assert.deepEqual([answer.pages.length, answer.total, answer.live.pages], [200, 250, 250]);
});
