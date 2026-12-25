// `asset:` references of a working folder (src/catalog/local, docs/contracts/media-catalog.md §6.2): one table of what a
// linked, an unlinked and an offline folder see, for `page check` and `foliwake dev` alike.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { ServerRefused, localAssets } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { page } from './asset-site.js';

const ID = `as_${'1'.repeat(20)}`;
const facts = (n = 1, alt = 'An arm.') => ({
  ...{ id: ID, path: 'signs/arm', n, alt, size: { width: 10, height: 10 } },
  version: { sha256: String(n).repeat(64), ext: 'png', kind: 'image', bytes: 5, class: 'private' },
});

let root;
let cacheBefore;
let folder;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-local-assets-'));
  cacheBefore = process.env.FOLIWAKE_CACHE_DIR;
});
after(async () => {
  if (cacheBefore === undefined) delete process.env.FOLIWAKE_CACHE_DIR;
  else process.env.FOLIWAKE_CACHE_DIR = cacheBefore;
  await rm(root, { recursive: true, force: true });
});
beforeEach(async (t) => {
  folder = path.join(root, t.name.replace(/\W+/g, '-').slice(0, 60));
  process.env.FOLIWAKE_CACHE_DIR = path.join(folder, 'cache');
  await mkdir(path.join(folder, 'content'), { recursive: true });
});

/** A server with one item at `signs/arm`; `down`: why it does not answer. */
function serverOf(state) {
  return {
    title: 'https://cms.test',
    memory: { origin: 'https://cms.test', site: 's' },
    async resolve(names) {
      state.asked = [...(state.asked ?? []), names];
      if (state.down) throw new Error(state.down);
      if (state.refuses) throw new ServerRefused(state.refuses, 'site');
      const answers = names.map((name) => ({
        name,
        item: name === 'signs/arm' ? state.item : null,
        near: ['signs/arm'],
      }));
      return { names: answers, maxBytes: 100 };
    },
    original: async () => Buffer.alloc(5),
  };
}
const pictures = (here) => ({
  has: async () => here,
  describe: async () => ({ ok: true, width: 1, height: 1, src: '/shown', srcset: [{ width: 1, url: '/shown' }] }),
  placeholder: () => ({ ok: true, width: 1, height: 1, src: '/empty', srcset: [{ width: 1, url: '/empty' }] }),
});

const contentRoot = () => path.join(folder, 'content');
async function built(body, assets) {
  await writeFile(path.join(contentRoot(), 'a.md'), page('a', body));
  const site = await buildSite({ cwd: folder, contentRoot: contentRoot(), assets });
  const [result] = site.pages;
  return { diagnostics: result.diagnostics, codes: result.diagnostics.map(({ code }) => code), body: result.body };
}

test('linked and online: names are checked, the item gives its alt text', async () => {
  const state = { item: facts() };
  const assets = localAssets({ link: { kind: 'server', server: serverOf(state) } });
  const good = await built('![](asset:signs/arm)', assets);
  assert.deepEqual(good.codes, []);
  assert.match(good.body, /alt="An arm\."/);
});

test('linked and online: an unknown name is an error with the nearest names', async () => {
  const link = { kind: 'server', server: serverOf({ item: facts() }) };
  const wrong = await built('![x](asset:signs/arn)', localAssets({ link }));
  assert.deepEqual(wrong.codes, ['CONTENT_ASSET_UNKNOWN']);
  assert.match(wrong.diagnostics[0].fix, /asset:signs\/arm/);
});

const TWO = '![x](asset:signs/arm)\n\n![y](asset:signs/arm)';
/** After one build online, the server is gone. `here`: whether the original is on this computer. */
const OFFLINE = {
  'an item known before, its picture here': [true, true, 1, /as of 2026-01-01T00:00:00\.000Z/, '/shown'],
  'an item known before, its picture not here': [true, false, 1, /could not be looked up/, '/empty'],
  'an item never seen': [false, true, 1, /could not be looked up/, '/empty'],
};
for (const [name, [seen, here, notes, message, src]] of Object.entries(OFFLINE)) {
  test(`linked and offline, ${name}: a warning, never an error`, async () => {
    const state = { item: facts() };
    const now = () => Date.parse('2026-01-01T00:00:00Z');
    const options = { link: { kind: 'server', server: serverOf(state) }, now };
    if (seen) await built(TWO, localAssets({ ...options, pictures: pictures(here) }));
    state.down = 'no route to host';
    const offline = await built(TWO, localAssets({ ...options, pictures: pictures(here) }));
    assert.deepEqual(offline.codes, Array(notes).fill('CONTENT_ASSET_UNCHECKED'));
    assert.match(offline.diagnostics[0].message, message);
    assert.ok(offline.body.includes(`src="${src}"`), offline.body);
  });
}

test('not linked: one warning a page, nothing is asked, and a name of no form is still an error', async () => {
  const link = { kind: 'unasked', why: 'This folder is not linked.', fix: 'Link it.' };
  const assets = localAssets({ link });
  assert.deepEqual((await built(TWO, assets)).codes, ['CONTENT_ASSET_UNCHECKED']);
  assert.deepEqual((await built('![x](asset:Signs/ARM)', assets)).codes, ['CONTENT_ASSET_INVALID']);
});

test('the names of a page are asked for together, only those of pages, and again once the answers are old', async () => {
  let clock = 0;
  const state = { item: facts() };
  const assets = localAssets({ link: { kind: 'server', server: serverOf(state) }, now: () => clock });
  const root = contentRoot();
  await writeFile(path.join(root, '.draft.md'), page('draft', '![x](asset:hidden/draft)'));
  await writeFile(path.join(folder, 'elsewhere.md'), page('elsewhere', '![x](asset:other/project)'));
  await symlink(path.join(folder, 'elsewhere.md'), path.join(root, 'link.md'));
  const literal = '`asset:in/code` and\n\n```\n![x](asset:in/fence)\n```';
  await built(`![x](asset:signs/arm) ![y](asset&#58;signs/leg)\n\n${literal}`, assets);
  assert.deepEqual(state.asked, [['signs/arm', 'signs/leg']]);
  assert.equal(await assets.renewed(), 0);
  state.item = facts(2);
  clock = 29_000;
  assert.equal(await assets.renewed(), 0, 'the answers are not old yet');
  clock = 31_000;
  assert.equal(await assets.renewed(), 1, 'the item changed');
  clock = 70_000;
  assert.equal(await assets.renewed(), 1, 'the same answers again are no change');
  assert.equal(state.asked.length, 3);
});

test('a picture over the limit of the site is an error, as at a sync', async () => {
  const large = facts();
  large.version.bytes = 101;
  const link = { kind: 'server', server: serverOf({ item: large }) };
  assert.deepEqual((await built(TWO, localAssets({ link }))).codes, Array(2).fill('CONTENT_ASSET_TOO_LARGE'));
});

const FORGETS = {
  'the name is unknown now': [{ item: null }, []],
  'the server refuses the site': [{ refuses: 'no access' }, null],
};
for (const [name, [answer, left]] of Object.entries(FORGETS)) {
  test(`${name}: nothing kept from before is used in the next offline run`, async () => {
    const state = { item: facts() };
    const run = () => built(TWO, localAssets({ link: { kind: 'server', server: serverOf(state) } }));
    assert.deepEqual((await run()).codes, []);
    Object.assign(state, answer);
    await run();
    Object.assign(state, { refuses: undefined, down: 'no route to host' });
    const { diagnostics } = await run();
    assert.match(diagnostics[0].message, /could not be looked up/);
    const files = await readdir(path.join(process.env.FOLIWAKE_CACHE_DIR, 'bindings', 'https%3A%2F%2Fcms.test'));
    assert.deepEqual(files, left === null ? [] : ['s.json']);
  });
}
