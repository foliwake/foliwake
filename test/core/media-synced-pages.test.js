// Pages of a synced source that name catalog items (docs/contracts/media-catalog.md §6.1, §7.4), over a real folder
// store, journal and core: a sync resolves names to items and keeps them in the snapshot, a preview binds the current
// version of those items, and the detectors tell a change of the page from a change of the catalog.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeCore } from '../../dist/core/index.js';
import { liveSyncInputs } from '../../dist/operations/site-content.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { openStore } from '../../dist/store/index.js';
import { entriesAt, page, usesOf } from '../catalog/asset-site.js';
import { mediaSites, newRequest, placed, png } from './media-site.js';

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
async function push(pages, front) {
  const files = Object.entries(pages).map(([id, body]) => ({
    path: `${id}.md`,
    data: Buffer.from(page(id, body, front)).toString('base64'),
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

/** The rendered pages the sync kept last in its page cache, by page. */
async function keptPages() {
  const folder = path.join((await t.runtime.siteSettings('a')).stateDir, 'cache/pages');
  const kept = new Map();
  for (const name of await readdir(folder, { recursive: true })) {
    if (!name.endsWith('.json') || name.startsWith('values')) continue;
    const file = path.join(folder, name);
    const entry = JSON.parse(await readFile(file, 'utf8'));
    const { id } = entry.page.result;
    const isNewer = !(kept.get(id)?.entry.at > entry.at);
    if (entry.rendered && isNewer) kept.set(id, { file, entry });
  }
  return kept;
}

test('a kept page is reused while its items are the same, and made again when an alt text changed', T, async () => {
  const pages = { home: 'Hello.', signs: '![](asset:signals/left)' };
  const codes = (operation) => problemsOf(operation).map(({ code }) => code);
  const first = await push(pages);
  ok(first);
  assert.deepEqual(codes(first), []);
  // A mark only the kept page has: seen again, the page was not compiled.
  const { file, entry } = (await keptPages()).get('signs');
  const mark = { code: 'KEPT', severity: 'warning', file: 'signs.md', line: 1, column: 1, message: 'kept', fix: null };
  entry.page.result.diagnostics.push({ ...mark, component: null, field: null });
  await writeFile(file, JSON.stringify(entry));
  const reused = await push(pages);
  ok(reused);
  assert.deepEqual(codes(reused), ['KEPT']);
  arm = (await core.media.edit({ ...change(arm), alt: '' })).item;
  const remade = await push(pages);
  ok(remade);
  assert.deepEqual(codes(remade), ['CONTENT_IMAGE_ALT_MISSING']);
});

const UNKNOWN_BLOCK = (body) => `:::later\n\n${body}\n\n:::`;
const V2 = 'authoring: blocks-v2\n';
/** A sync with a catalog that has `items` (path → id), as after a path was given to another item. */
async function syncedWith(items, maxBytes = 1000) {
  const config = await t.runtime.siteSettings('a');
  const version = { n: 1, sha256: 'a'.repeat(64), ext: 'png', bytes: 10, class: 'private' };
  const itemOf = ([at, id]) => [
    id,
    { id, path: at, kind: 'image', aliases: [], fields: { alt: 'x' }, current: 1, versions: [version] },
  ];
  const state = { items: Object.fromEntries(Object.entries(items).map(itemOf)) };
  const assets = { catalog: { read: async () => ({ state }) }, maxBytes, suggest: false };
  const registry = await loadRegistry();
  return syncSource(config, 'content', { registry, env: process.env, ...liveSyncInputs(config), assets });
}

test('names in a block the live code does not know are kept, also escaped, and never rebound', T, async () => {
  const [a, b] = ['1', '2'].map((c) => `as_${c.repeat(20)}`);
  const body = UNKNOWN_BLOCK('![x](asset&#58;maps/town)');
  const files = [{ path: 'later.md', data: Buffer.from(page('later', body, V2)).toString('base64') }];
  await wait(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected: await selected() } }));
  const first = await syncedWith({ 'maps/town': a });
  assert.ok(first.accepted, JSON.stringify(first.diagnostics));
  assert.deepEqual((await manifest()).assets, { 'asset:maps/town': { item: a, ref: 'asset:maps/town' } });
  // Whatever is wrong with the item meanwhile, the name keeps what it meant.
  for (const [items, limit] of [[{ 'maps/town': a }, 5], [{}]]) {
    assert.ok((await syncedWith(items, limit)).accepted);
    assert.deepEqual((await manifest()).assets, { 'asset:maps/town': { item: a, ref: 'asset:maps/town' } });
  }
  const before = await selected();
  for (const _ of [1, 2]) {
    const refused = await syncedWith({ 'maps/town': b });
    assert.equal(refused.accepted, false);
    const [problem] = refused.diagnostics.filter(({ severity }) => severity === 'error');
    assert.equal(problem.code, 'CONTENT_ASSET_REBOUND');
    assert.equal(problem.nativeId, 'later');
    assert.equal(await selected(), before);
  }
  const wrong = await push({ later: UNKNOWN_BLOCK('![x](asset:Maps/Town)') }, V2);
  assert.ok(problemsOf(wrong).some(({ code }) => code === 'CONTENT_ASSET_INVALID'));
  ok(await push({ home: 'Hello.', signs: '![An arm](asset:signals/left)' })); // for the tests below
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

test('a reviewed page goes live as reviewed, though its picture was replaced since', T, async () => {
  ok(await preview());
  const { site_release: reviewed } = (await core.sites.status({ site: 'a' })).preview;
  const { signs } = await entriesAt(store, 'preview');
  const [name] = Object.keys(signs.metadata.assets.versions);
  const item = await core.media.get({ site: 'a', item: `~${name.split('@')[0]}` });
  const file = await t.upload('a', await png(600, 24, { r: 90, g: 9, b: 9 }));
  await core.media.addVersion({ ...change(item), file });
  ok(await wait(await core.channels.publish({ site: 'a', pages: ['signs'], expect: { preview: reviewed } })));
  const live = await entriesAt(store, 'live');
  assert.deepEqual(live.signs.metadata.assets, signs.metadata.assets);
  ok(await preview());
  const { signs: next } = await entriesAt(store, 'preview');
  assert.notDeepEqual(next.metadata.assets, signs.metadata.assets);
});

test('a linked recording: named in the snapshot, listed by the preview, and one of its uses', T, async () => {
  const talk = await placed(t, 'voice/talk', Buffer.from('ID3-talk'), { ext: 'mp3' });
  ok(await push({ home: 'Hello.', signs: '![An arm](asset:signals/left)', talk: '[Listen](asset:voice/talk)' }));
  assert.deepEqual((await manifest()).assets['asset:voice/talk'], { item: talk.id, ref: 'asset:voice/talk' });
  ok(await preview());
  const entry = (await entriesAt(store, 'preview')).talk;
  assert.deepEqual(entry.media, [`media/${talk.file.sha256}.mp3`]);
  assert.equal(entry.source_digest, (await manifest()).items.find((item) => item.page_id === 'talk').digest);
  const uses = await core.media.uses({ site: 'a', item: 'voice/talk' });
  assert.deepEqual(
    uses.pages.map(({ id }) => id),
    ['talk'],
  );
  const graph = await core.sites.storageGraph({ site: 'a', pages: [{ id: 'talk' }], channel: 'preview' });
  assert.deepEqual([graph.coverage.graph.state, graph.coverage.graph.problems], ['complete', 0]);
  const [object] = graph.nodes.filter((node) => JSON.stringify(node).includes(`${talk.file.sha256}.mp3`));
  assert.equal(object.presence, 'present');
  assert.deepEqual(await updated(), []);
  await assert.rejects(core.media.trash(change({ id: talk.id, rev: 1 })), 'a page of the preview links it');
});

test('after a restart the next preview binds the same version', T, async () => {
  const before = await entriesAt(store, 'preview');
  await closeCore(t.runtime);
  ok(await preview());
  assert.deepEqual((await entriesAt(store, 'preview')).signs, before.signs);
});
