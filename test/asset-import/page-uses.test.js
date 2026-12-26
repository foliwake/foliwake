// `media.pageUses`: what pages of a release took from the catalog, told from the release alone
// (docs/contracts/media-catalog.md §11).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';

import { accessTestHooks } from '../../dist/core/media/access.js';
import { openStore } from '../../dist/store/index.js';
import { entriesAt } from '../catalog/asset-site.js';
import { newRequest, refusedWith } from '../core/media-site.js';
import { T, importSite, newPicture } from './import-site.js';

let t;
let one;
let secret;
const uses = (input = {}) => t.author.media.pageUses({ site: 'a', channel: 'preview', paths: ['/signs'], ...input });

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
  assert.deepEqual(await uses(), { release: null, pages: [{ path: '/signs', page: null }] });
});

test('each use as its page was built, also after the item moved and got another picture', T, async () => {
  await t.preview();
  const change = { site: 'a', request: newRequest(), item: `~${one.id}`, rev: one.rev };
  const { item } = await t.author.media.move({ ...change, to: 'signs/moved' });
  const file = await t.upload('a', await newPicture());
  await t.author.media.addVersion({ ...change, request: newRequest(), rev: item.rev, file });
  const { release, pages } = await uses({ paths: ['/plain', '/signs', '/nowhere'] });
  assert.match(release, /^sr_/);
  assert.deepEqual(
    pages.map(({ path, page }) => [path, page?.uses]),
    [
      ['/plain', []],
      ['/signs', [
        rowOf('body:image:1', 'asset:signs/one', one),
        rowOf('body:image:2', 'asset:secret/two', secret),
      ]],
      ['/nowhere', undefined],
    ],
  );
});

test('an item the caller may not read is not named', T, async () => {
  accessTestHooks.refuses = ({ path }) => path.startsWith('secret/');
  const [{ page }] = (await uses()).pages;
  assert.deepEqual(page.uses[1], { occ: 'body:image:2', as: null, item: null, version: null, sha256: null });
  assert.equal(page.uses[0].item, one.id);
});

test('another release than the one read before is refused', T, async () => {
  const { release } = await uses({ paths: [] });
  await uses({ release });
  await t.write({ art: {}, pages: { signs: ['![One](asset:signs/one)', ''] } });
  await t.preview();
  assert.equal((await refusedWith(uses({ release }))).code, 'MEDIA_RELEASE_CHANGED');
});

test('a record that is gone is told as unknown, not as empty', T, async () => {
  const store = openStore((await t.runtime.siteSettings('a')).store);
  const { signs } = await entriesAt(store, 'preview');
  const name = `${signs.metadata.assets.uses.slice('sha256:'.length)}.json`;
  const files = await readdir(t.project.root, { recursive: true });
  await rm(path.join(t.project.root, files.find((file) => file.endsWith(name))));
  assert.equal((await uses()).pages[0].page.uses, null);
});
