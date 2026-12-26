// `asset:` references of a working folder (src/catalog/local, docs/contracts/media-catalog.md §6.2): one table of what a
// linked, an unlinked and an offline folder see, for `page check` and `foliwake dev` alike.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { localAssets } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { page } from './asset-site.js';

const ID = `as_${'1'.repeat(20)}`;
const facts = (n = 1, alt = 'An arm.') => ({
  ...{ id: ID, path: 'signs/arm', n, alt, size: { width: 10, height: 10 } },
  version: { sha256: String(n).repeat(64), ext: 'png', kind: 'image', bytes: 5, class: 'private' },
});

let root;
let folder;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-local-assets-'));
});
after(() => rm(root, { recursive: true, force: true }));
beforeEach(async (t) => {
  folder = path.join(root, t.name.replace(/\W+/g, '-').slice(0, 60));
  await mkdir(path.join(folder, 'content'), { recursive: true });
});

/** A server with one item at `signs/arm`; `down`: why it does not answer; `unasked`: nobody is asked now. */
const sourceOf = (state) => async () => {
  if (state.unasked) return { kind: 'unasked', why: 'This computer is not signed in.', fix: 'Sign in.' };
  return { kind: 'server', server: serverOf(state) };
};
const serverOf = (state) => ({
  title: 'https://cms.test',
  async resolve(names) {
    state.asked = [...(state.asked ?? []), names];
    if (state.down) throw new Error(state.down);
    const item = (name) => (name === 'signs/arm' ? state.item : null);
    return { names: names.map((name) => ({ name, item: item(name), near: ['signs/arm'] })), maxBytes: 100 };
  },
  original: async () => Buffer.alloc(5),
});
const linked = (state, more) => localAssets({ source: sourceOf(state), ...more });

const contentRoot = () => path.join(folder, 'content');
async function built(body, assets) {
  await writeFile(path.join(contentRoot(), 'a.md'), page('a', body));
  const site = await buildSite({ cwd: folder, contentRoot: contentRoot(), assets });
  const [result] = site.pages;
  return { diagnostics: result.diagnostics, codes: result.diagnostics.map(({ code }) => code), body: result.body };
}

test('names are checked, and the item gives its alt text', async () => {
  const good = await built('![](asset:signs/arm)', linked({ item: facts() }));
  assert.deepEqual(good.codes, []);
  assert.match(good.body, /alt="An arm\."/);
});

test('an unknown name is an error with the nearest names, a picture over the limit one as at a sync', async () => {
  const wrong = await built('![x](asset:signs/arn)', linked({ item: facts() }));
  assert.deepEqual(wrong.codes, ['CONTENT_ASSET_UNKNOWN']);
  assert.match(wrong.diagnostics[0].fix, /asset:signs\/arm/);
  const large = facts();
  large.version.bytes = 101;
  const over = await built(TWO, linked({ item: large }));
  assert.deepEqual(over.codes, Array(2).fill('CONTENT_ASSET_TOO_LARGE'));
});

const TWO = '![x](asset:signs/arm)\n\n![y](asset:signs/arm)';
const NO_ANSWER = { 'not signed in': { unasked: true }, 'no answer': { down: 'no route to host' } };
for (const [name, state] of Object.entries(NO_ANSWER)) {
  test(`${name}: one warning a page and nothing from before; a name of no form is still an error`, async () => {
    const known = { item: facts() };
    let clock = 0;
    const assets = linked(known, { now: () => clock });
    assert.deepEqual((await built(TWO, assets)).codes, []);
    Object.assign(known, state);
    clock = 30_000;
    assert.deepEqual((await built(TWO, assets)).codes, ['CONTENT_ASSET_UNCHECKED']);
    assert.deepEqual((await built('![x](asset:Signs/ARM)', assets)).codes, ['CONTENT_ASSET_INVALID']);
  });
}

test('the names of all pages are asked for together, and only those of pages', async () => {
  const state = { item: facts() };
  const root = contentRoot();
  await writeFile(path.join(root, '.draft.md'), page('draft', '![x](asset:hidden/draft)'));
  await writeFile(path.join(folder, 'elsewhere.md'), page('elsewhere', '![x](asset:other/project)'));
  await symlink(path.join(folder, 'elsewhere.md'), path.join(root, 'link.md'));
  const others = Array.from({ length: 40 }, (_, n) => `p${n}`);
  for (const id of others) await writeFile(path.join(root, `${id}.md`), page(id, `![x](asset:of/${id})`));
  const literal = '`asset:in/code` and\n\n```\n![x](asset:in/fence)\n```';
  await built(`![x](asset:signs/arm) ![y](asset&#58;signs/leg)\n\n${literal}`, linked(state));
  assert.deepEqual(state.asked, [[...others.map((id) => `of/${id}`), 'signs/arm', 'signs/leg'].sort()]);
});

test('the answer is for exactly the present names, and asked again when they or 30 seconds passed', async () => {
  let clock = 0;
  const state = { item: facts() };
  const assets = linked(state, { now: () => clock });
  const shown = async () => (await assets.pictureOf(facts().version)) !== null;
  await built(TWO, assets);
  await built(TWO, assets);
  assert.equal(state.asked.length, 1, 'the same names');
  clock = 25_000;
  await built(`${TWO} ![y](asset:signs/leg)`, assets);
  assert.deepEqual(state.asked.at(-1), ['signs/arm', 'signs/leg'], 'all names, not the new one alone');
  assert.equal(await assets.renewed(), 0);
  state.item = facts(2);
  clock = 55_000;
  assert.equal(await assets.renewed(), 1, 'the item changed');
  clock = 90_000;
  assert.equal(await assets.renewed(), 1, 'the same answer again is no change');
  state.item = facts();
  await built(TWO, assets);
  assert.equal(await shown(), true);
  await built('No picture.', assets);
  const asked = state.asked.length;
  assert.equal(await shown(), false, 'no page names it any more');
  clock = 200_000;
  await assets.renewed();
  assert.equal(state.asked.length, asked, 'nothing to ask for');
});
