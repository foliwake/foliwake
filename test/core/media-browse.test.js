// Browsing the media catalog and planning an upload: folders, tags, and what `media.create` would meet. The plan and
// the create follow one rule, so each row asks both.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';

import { accessTestHooks } from '../../dist/core/media/access.js';
import { fileOf, mediaSites, newRequest, png, refusedWith, settled } from './media-site.js';

let t;
let media;
let signs;
let older;
let moved;
let unused;
const create = (path, file, more = {}) => media.create({ site: 'a', request: newRequest(), path, file, ...more });

before(async () => {
  t = await mediaSites({ ids: ['a'] });
  ({ media } = t.author);
  const [first, second, third, fourth] = await Promise.all(
    ['#102030', '#203040', '#304050', '#405060'].map((colour) => png(12, 8, colour)),
  );
  older = await t.upload('a', first);
  signs = await t.upload('a', second);
  moved = await t.upload('a', third);
  unused = await t.upload('a', fourth);
  const { item } = await create('ge/signs/yield', older, { tags: ['sign', 'road'] });
  await media.addVersion({ site: 'a', request: newRequest(), item: item.path, rev: item.rev, file: signs });
  const former = await create('ge/former', moved, { tags: ['sign', 'sign'] });
  await media.move({ site: 'a', request: newRequest(), item: 'ge/former', rev: former.item.rev, to: 'site/moved' });
  await create('top', await t.upload('a', await png(9, 9, '#777777')));
});
after(() => t?.close());
afterEach(() => (accessTestHooks.refuses = undefined));

const plan = async (path, file) => {
  const { files } = await media.createPlan({ site: 'a', files: [{ path, file }] });
  return files[0];
};

test('a folder lists its immediate subfolders with what is below them', async () => {
  const top = await media.tree({ site: 'a' });
  assert.deepEqual(top, {
    folder: null,
    items: 1,
    folders: [
      { name: 'ge', path: 'ge', items: 1, folders: 1 },
      { name: 'site', path: 'site', items: 1, folders: 0 },
    ],
  });
  const inside = await media.tree({ site: 'a', folder: 'ge' });
  assert.deepEqual(inside, {
    folder: 'ge',
    items: 0,
    folders: [{ name: 'signs', path: 'ge/signs', items: 1, folders: 0 }],
  });
  const nowhere = await media.tree({ site: 'a', folder: 'g' });
  assert.deepEqual(nowhere, { folder: 'g', items: 0, folders: [] }, 'a prefix of a name is no folder');
});

test('tags are counted once for each item, the most used first', async () => {
  assert.deepEqual(await media.tags({ site: 'a' }), {
    tags: [
      { tag: 'sign', items: 2 },
      { tag: 'road', items: 1 },
    ],
    total: 2,
  });
});

test('folders, tags and the plan say nothing of an item the caller may not read', async () => {
  accessTestHooks.refuses = ({ path }) => path.startsWith('ge/');
  const { folders } = await media.tree({ site: 'a' });
  assert.deepEqual(
    folders.map(({ path }) => path),
    ['site'],
  );
  assert.deepEqual((await media.tags({ site: 'a' })).tags, [{ tag: 'sign', items: 1 }]);
  assert.deepEqual(await plan('site/copy', signs), { outcome: 'duplicate', item: null, problem: null });
  assert.equal((await plan('ge/signs/yield', signs)).problem?.code, 'ROLE_FORBIDS');
});

/** The rule of exact duplicates: what the plan says, and what the create of the same file at the same path answers. */
const ROWS = [
  ['another file at a free path', 'new/one', () => unused, 'new', null, 'created'],
  ['the same file at its own path', 'ge/signs/yield', () => signs, 'unchanged', 'ge/signs/yield', 'unchanged'],
  ['the same file at a former path of its item', 'ge/former', () => moved, 'unchanged', 'site/moved', 'unchanged'],
  ['the same file at a free path', 'new/two', () => signs, 'duplicate', 'ge/signs/yield', 'MEDIA_DUPLICATE'],
  ['another file at a taken path', 'site/moved', () => older, 'taken', 'site/moved', 'CATALOG_NAME_TAKEN'],
  ['another file at a former path', 'ge/former', () => older, 'taken', 'site/moved', 'CATALOG_NAME_IS_ALIAS'],
  ['the file of an older version only', 'new/three', () => older, 'new', null, 'created'],
];
for (const [name, path, fileOfRow, outcome, item, answer] of ROWS) {
  test(`${name}: ${outcome}, and the create answers ${answer}`, async () => {
    const planned = await plan(path, fileOfRow());
    assert.deepEqual([planned.outcome, planned.item?.path ?? null, planned.problem], [outcome, item, null]);
    const got = await settled(create(path, fileOfRow()));
    assert.equal(got.refused?.code ?? got.outcome, answer);
  });
}

test('a file the site does not take is refused by the plan, before a byte is sent', async () => {
  const large = { ...fileOf(Buffer.from('x')), bytes: 65 * 1024 * 1024 };
  assert.equal((await plan('new/large', large)).problem?.code, 'CONTENT_DATA_TOO_LARGE');
  const film = { ...fileOf(Buffer.from('x')), ext: 'mov' };
  assert.equal((await plan('new/film', film)).outcome, 'refused');
  const video = { ...film, ext: 'mp4' };
  assert.equal((await plan('new/film', video)).outcome, 'refused', 'this site does not allow videos');
});

test('a plan is for 1 to 20 files', async () => {
  const file = { path: 'new/x', file: signs };
  for (const files of [[], Array(21).fill(file)]) {
    const { category } = await refusedWith(media.createPlan({ site: 'a', files }));
    assert.equal(category, 'invalid');
  }
});
