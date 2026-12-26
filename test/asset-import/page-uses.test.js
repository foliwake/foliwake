// `media.pageUses`: what pages of a release took from the catalog, told from the release alone
// (docs/contracts/media-catalog.md §11).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';

import { accessTestHooks } from '../../dist/core/media/access.js';
import { openStore } from '../../dist/store/index.js';
import { deleteLocalObjects } from '../../dist/store/local-admin.js';
import { entriesAt } from '../catalog/asset-site.js';
import { newRequest, refusedWith } from '../core/media-site.js';
import { T, importSite, newPicture, page } from './import-site.js';

let t;
let one;
let secret;
const ask = (input = {}) =>
  t.author.media.pageUses({ site: 'a', channel: 'preview', source: 'content', ...input });
const usesOf = async (id) => (await ask()).pages.find((page) => page.id === id).uses;

before(async () => {
  t = await importSite();
  one = await t.person('signs/one', await newPicture());
  secret = await t.person('secret/two', await newPicture());
  const body = '![One](asset:signs/one)\n\n![Two](asset:secret/two)';
  await t.write({ art: {}, pages: { signs: [body, ''], plain: ['No picture.', ''] } });
}, T);
after(() => t?.close());
afterEach(() => (accessTestHooks.refuses = undefined));

const rowOf = (occ, as, { id, versions: [{ sha256 }] }) => ({ occ, as, item: id, version: 1, sha256 });

test('no release: nothing is there', T, async () => {
  assert.deepEqual(await ask(), { release: null, made: null, pages: [], next: null });
});

test('each use as its page was built, also after the item moved and got another picture', T, async () => {
  await t.preview();
  const change = { site: 'a', request: newRequest(), item: `~${one.id}`, rev: one.rev };
  const { item } = await t.author.media.move({ ...change, to: 'signs/moved' });
  const file = await t.upload('a', await newPicture());
  await t.author.media.addVersion({ ...change, request: newRequest(), rev: item.rev, file });
  const { release, made, pages, next } = await ask();
  assert.match(release, /^sr_/);
  assert.deepEqual([made, next], [{ revision: null, whole: true }, null]);
  assert.deepEqual(
    pages.map(({ path, uses }) => [path, uses]),
    [
      ['/plain', []],
      ['/signs', [rowOf('body:image:1', 'asset:signs/one', one), rowOf('body:image:2', 'asset:secret/two', secret)]],
    ],
  );
});

test('the release alone, without the pages', T, async () => {
  const { release } = await ask();
  assert.deepEqual(await ask({ source: undefined }), { release, made: null, pages: [], next: null });
});

test('an item the caller may not read is not named', T, async () => {
  accessTestHooks.refuses = ({ path }) => path.startsWith('secret/');
  const uses = await usesOf('signs');
  assert.deepEqual(uses[1], { occ: 'body:image:2', as: null, item: null, version: null, sha256: null });
  assert.equal(uses[0].item, one.id);
});

test('another release than the one read before is refused', T, async () => {
  const { release } = await ask();
  await ask({ release });
  await t.write({ art: {}, pages: { signs: ['![One](asset:signs/one)', ''] } });
  await t.preview();
  assert.equal((await refusedWith(ask({ release }))).code, 'MEDIA_RELEASE_CHANGED');
});

test('a record that is gone is told as unknown, not as empty', T, async () => {
  const store = openStore((await t.runtime.siteSettings('a')).store);
  const { signs } = await entriesAt(store, 'preview');
  const record = signs.metadata.assets.uses.slice('sha256:'.length);
  assert.equal(deleteLocalObjects(store.root, [`bindings/v1/assets/uses/${record}.json`]), 1);
  assert.equal(await usesOf('signs'), null);
});

test('a source of many pages is told in parts, each page once', T, async () => {
  const pages = Object.fromEntries(Array.from({ length: 230 }, (_, at) => [`p${at}`, ['Text.', '']]));
  await t.write({ art: {}, pages });
  await t.preview();
  const all = await t.server.pages('preview', 'content');
  assert.equal(new Set(all.pages.map(({ id }) => id)).size, 230);
  assert.equal(all.pages.length, 230);
  assert.equal((await ask()).pages.length, 100);
});

test('a preview of some pages did not make the source anew', T, async () => {
  await writeFile(path.join(t.root, 'p1.md'), page('p1', 'Other text.'));
  await t.preview(['p1']);
  assert.equal((await ask()).made.whole, false);
});
