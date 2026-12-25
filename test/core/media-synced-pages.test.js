// Pages of a synced source that name catalog items (docs/contracts/media-catalog.md §6.1, §7.4), over a real folder
// store, journal and core: a sync resolves names to items and keeps them in the snapshot, a preview binds the current
// version of those items, and the detectors tell a change of the page from a change of the catalog.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeCore } from '../../dist/core/index.js';
import { openStore } from '../../dist/store/index.js';
import { entriesAt, page, usesOf } from '../catalog/asset-site.js';
import { mediaSites, newRequest, png } from './media-site.js';

const T = { timeout: 180_000 };
const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};

let t;
let core;
let store;
let arm;
const wait = async (operation) => {
  const done = await core.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 });
  return done;
};
const selected = async () => (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
async function push(pages) {
  const files = Object.entries(pages).map(([id, body]) => ({
    path: `${id}.md`,
    data: Buffer.from(page(id, body)).toString('base64'),
  }));
  return wait(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected: await selected() } }));
}
const manifest = async () => {
  const { stateDir } = await t.runtime.siteSettings('a');
  const folder = path.join(stateDir, 'sources/content/snapshots', await selected());
  return JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8'));
};
async function preview(pages = null) {
  const now = (await core.sites.status({ site: 'a' })).preview?.site_release ?? null;
  return wait(await core.channels.preview({ site: 'a', pages, expect: { preview: now } }));
}
/** The pages marked "data updated". */
const updated = async () => {
  const { pages } = await core.pages.list({ site: 'a', filter: 'dataUpdated' });
  return pages.map(({ id }) => id);
};
const ok = (operation) =>
  assert.equal(operation.state, 'succeeded', JSON.stringify([operation.error, operation.result]));
const problemsOf = (operation) => operation.result.results[0].diagnostics;
const change = (item) => ({ site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev });

before(async () => {
  t = await mediaSites({ ids: ['a'], sources: [SOURCE] });
  core = t.operator;
  store = openStore((await t.runtime.siteSettings('a')).store);
  const file = await t.upload('a', await png(600, 20, { r: 9, g: 9, b: 9 }));
  const input = { site: 'a', request: newRequest(), path: 'signals/arm-left', file, alt: 'An arm.' };
  arm = (await core.media.create(input)).item;
});
after(async () => {
  await t?.close();
});

test('a snapshot whose pages name no item has no map and names none', T, async () => {
  ok(await push({ home: 'Hello.' }));
  assert.equal('assets' in (await manifest()), false);
});

test('an unknown name fails the sync at the reference, with the nearest names; nothing is selected', T, async () => {
  const before = await selected();
  const failed = await push({ home: 'Hello.', signs: 'Look:\n\n![](asset:signals/arm-lfet)' });
  assert.equal(failed.state, 'failed');
  const [problem] = problemsOf(failed).filter(({ severity }) => severity === 'error');
  assert.equal(problem.code, 'CONTENT_ASSET_UNKNOWN');
  assert.match(problem.fix, /`asset:signals\/arm-left`/);
  assert.equal(await selected(), before);
});

test('a sync keeps which item each name means; a preview binds its version', T, async () => {
  ok(await push({ home: 'Hello.', signs: `![](asset:signals/arm-left)\n\n![x](asset:~${arm.id})` }));
  const { assets, items } = await manifest();
  assert.deepEqual(assets, {
    'asset:signals/arm-left': { item: arm.id, ref: 'asset:signals/arm-left' },
    [`asset:~${arm.id}`]: { item: arm.id, ref: `asset:~${arm.id}` },
  });
  ok(await preview());
  const { signs } = await entriesAt(store, 'preview');
  assert.deepEqual(Object.keys(signs.metadata.assets.versions), [`${arm.id}@1`]);
  assert.equal(signs.source_digest, items.find((item) => item.page_id === 'signs').digest, 'one source identity');
});

test('a move needs no sync: the snapshot names the item; a new sync finds it by its former path', T, async () => {
  arm = (await core.media.move({ ...change(arm), to: 'signals/left' })).item;
  ok(await preview());
  const { signs } = await entriesAt(store, 'preview');
  assert.deepEqual(Object.keys(signs.metadata.assets.versions), [`${arm.id}@1`]);
  const before = await selected();
  ok(await push({ home: 'Hello.', signs: `![](asset:signals/arm-left)\n\n![x](asset:~${arm.id})` }));
  assert.equal(await selected(), before, 'nothing the pages say or mean changed');
});

test('a replaced picture is in the next preview without a sync; the page itself is unchanged', T, async () => {
  const before = await entriesAt(store, 'preview');
  assert.deepEqual(await updated(), []);
  const file = await t.upload('a', await png(50, 50, { r: 1, g: 200, b: 1 }));
  arm = (await core.media.addVersion({ ...change(arm), file })).item;
  assert.deepEqual(await updated(), ['signs'], 'the page is marked, with no sync and no new preview');
  ok(await preview(['signs']));
  assert.deepEqual(await updated(), []);
  arm = (await core.media.edit({ ...change(arm), alt: 'An arm, bent.' })).item;
  assert.deepEqual(await updated(), ['signs'], 'an alt text the page took');
  arm = (await core.media.edit({ ...change(arm), alt: 'An arm.', tags: ['signals'] })).item;
  assert.deepEqual(await updated(), [], 'a tag marks nothing');
  const after = await entriesAt(store, 'preview');
  assert.deepEqual(Object.keys(after.signs.metadata.assets.versions), [`${arm.id}@2`]);
  assert.equal(after.signs.source_digest, before.signs.source_digest);
  assert.deepEqual((await usesOf(store, after.signs))[0].took, { alt: 'An arm.' });
});

test('a sync warns of a missing alt text only when the item has none either, also from its page cache', T, async () => {
  const pages = { home: 'Hello.', signs: '![](asset:signals/left)' };
  const missing = (operation) =>
    problemsOf(operation).filter(({ code }) => code === 'CONTENT_IMAGE_ALT_MISSING').length;
  const first = await push(pages);
  ok(first);
  assert.equal(missing(first), 0);
  arm = (await core.media.edit({ ...change(arm), alt: '' })).item;
  const second = await push(pages);
  ok(second);
  assert.equal(missing(second), 1);
});

test('page changes and page check read the same catalog', T, async () => {
  const { diagnostics } = await core.content.validate({ site: 'a', input: { kind: 'workspace' } });
  assert.deepEqual(
    diagnostics.filter(({ code }) => code.startsWith('CONTENT_ASSET')).map(({ code }) => code),
    [],
  );
  const { pages } = await core.content.changes({ site: 'a', input: { kind: 'workspace' } });
  assert.equal(pages.find(({ id }) => id === 'signs').state, 'new');
});

test('the publication is refused with a clear reason, and live is unchanged', T, async () => {
  ok(await preview());
  const { site_release: reviewed } = (await core.sites.status({ site: 'a' })).preview;
  const refused = await wait(
    await core.channels.publish({ site: 'a', pages: ['signs'], expect: { preview: reviewed } }),
  );
  assert.equal(refused.state, 'failed');
  assert.equal(refused.error.code, 'PUBLISH_ASSETS_UNSUPPORTED');
  assert.deepEqual(await entriesAt(store, 'live'), {});
});

test('after a restart the next preview binds the same version', T, async () => {
  const before = await entriesAt(store, 'preview');
  await closeCore(t.runtime);
  ok(await preview());
  assert.deepEqual((await entriesAt(store, 'preview')).signs, before.signs);
});
