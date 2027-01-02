// The documents of collections in a source sync (structured-content.md §5.7): a limit of their own, kept while the
// source lists them unchanged, read several at once; what only other code than live names never stops the sync. And
// the check of waiting edits, which reads none of them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { descriptor as folderDescriptor } from '../../dist/sources/local-markdown/index.js';
import { sourcePending } from '../../dist/sources/pending.js';
import { readManifest, resolveContentRoot } from '../../dist/sources/snapshots.js';
import { siteTables } from '../../dist/collections/table-source.js';
import { inlineRegistry, makeSite, NO_PUBLISHED, pageText, removeDir, tempDir } from '../sources/helpers.js';
import { english, placeFiles, placesCode, ROOT } from './document-records.js';
import { T } from './entity-site.js';

const ID = 'inline-documents';
const digestOf = (text) => `f${[...text].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 1e9, 7)}`;
const coded = (code, message) => Object.assign(new Error(message), { code });

const ABOUT = { nativeId: 'about', revision: 'v1', path: 'about.md' };

/** A source with the page `about` and the documents in `state.documents`; it counts what is read of them. */
function documentsPlugin(state) {
  const capabilities = { ...folderDescriptor.capabilities, concurrentReads: 4 };
  const descriptor = { ...folderDescriptor, id: ID, capabilities };
  const item = () => ({ ...ABOUT, fingerprint: state.about ?? 'about-1' });
  const below = (root) => Object.keys(state.documents).filter((name) => name.startsWith(`${root}/`));
  const create = async (_settings, { collectionDocumentRoot }) => ({
    checkConnection: async () => ({ ok: true, target: ID, revision: null, binding: null, diagnostics: [] }),
    beginScan: async () => ({ scanId: 's', consistency: 'observed-current', revision: null, binding: null }),
    async listItems() {
      const open = Object.keys(state.documents).filter((name) => collectionDocumentRoot?.(name) == null);
      const items = open.map((name) => ({ nativeId: name, revision: null, path: name }));
      return { items: [item(), ...items], next: null, complete: true };
    },
    async readPage({ nativeId, pageId }) {
      state.pages.push(nativeId);
      const ready = {
        kind: 'ready',
        nativeId,
        pageId,
        revision: 'v1',
        document: 'about.md',
        media: [],
        diagnostics: [],
      };
      const made = { normalizationVersion: descriptor.normalizationVersion, fetchedAt: new Date().toISOString() };
      const locations = { kind: 'identity', file: 'about.md' };
      return {
        ...ready,
        ...made,
        locations,
        markdown: Buffer.from(pageText({ id: pageId, pagePath: '/places/about' })),
      };
    },
    readMedia: async () => assert.fail('the page has no media'),
    async listCollectionDocuments(_scan, root) {
      const names = below(root);
      if (names.length === 0) throw coded('SOURCE_ITEM_MISSING', `there is no folder ${root}`);
      const fingerprint = (name) => (state.unmarked ? null : digestOf(state.documents[name]));
      return names.map((path) => ({ path, fingerprint: fingerprint(path) }));
    },
    async readCollectionDocument({ path }) {
      state.read.push(path);
      state.most = Math.max(state.most, (state.running += 1));
      await new Promise((resolve) => setTimeout(resolve, 1));
      state.running -= 1;
      return { kind: 'ready', path, bytes: Buffer.from(state.documents[path]), revision: 'r1' };
    },
    close: async () => {},
  });
  return { descriptor, validateConfig: () => ({ ok: true }), create };
}

/** A site over that source; `configs`: the codes that name collections. */
async function sourceOf(t, documents, configs = { live: placesCode({ source: 'places' }), waiting: null }) {
  const state = { documents, read: [], pages: [], running: 0, most: 0 };
  const dir = await tempDir('document-sync');
  t.after(() => removeDir(dir));
  const registry = inlineRegistry(documentsPlugin(state));
  const sources = [{ id: 'places', plugin: ID, owns: ['/places'], settings: { root: dir } }];
  const site = makeSite({ dir, sources, registry });
  const collections = async () => state.configs;
  state.configs = configs;
  const sync = (extra = {}) => {
    state.read.length = 0;
    state.pages.length = 0;
    return syncSource(site, 'places', { registry, publishedPages: NO_PUBLISHED, collections, ...extra });
  };
  const pending = () => sourcePending(site, 'places', { registry, scratchDir: dir, collections });
  const kept = async (result) => (await readManifest(site, 'places', result.snapshot)).collection_documents;
  return { state, site, registry, sync, pending, kept };
}

const selected = (result) => assert.equal(result.status, 'selected', JSON.stringify(result));
const COUNT = 40;

test('documents are read several at once, and only the changed ones at the next sync', T, async (t) => {
  const { state, site, sync, kept } = await sourceOf(t, placeFiles(COUNT));
  const first = await sync();
  selected(first);
  assert.equal(state.read.length, 2 * COUNT);
  assert.equal(state.most, 4, 'as many at once as the connector allows');
  state.documents[`${ROOT}/place-7/en.md`] = english('Granite Bridge');
  const second = await sync();
  selected(second);
  assert.deepEqual(state.read, [`${ROOT}/place-7/en.md`]);
  assert.deepEqual(state.pages, [], 'an unchanged page is kept too');
  const before = await kept(first);
  const after = await kept(second);
  assert.equal(Object.keys(after[ROOT]).length, 2 * COUNT);
  assert.equal(after[ROOT]['place-8/en.md'], before[ROOT]['place-8/en.md']);
  const code = state.configs.live;
  const tables = siteTables(site, { places: { snapshot: second.snapshot } });
  const table = await tables.read(code.collections.get('events'), code.models.get('event'));
  assert.equal(table.rows.length, COUNT);
  assert.ok(JSON.stringify(table.rows).includes('Granite Bridge'));
  assert.equal((await sync({ incremental: false })).status, 'unchanged');
  assert.equal(state.read.length, 2 * COUNT, 'a full sync reads everything');
});

test('a source that lists no fingerprints has its documents read at every sync', T, async (t) => {
  const { state, sync } = await sourceOf(t, placeFiles(3));
  state.unmarked = true;
  selected(await sync());
  assert.equal((await sync()).status, 'unchanged');
  assert.equal(state.read.length, 6);
});

test('documents have a limit of their own, named with both numbers', T, async (t) => {
  const { state, sync } = await sourceOf(t, placeFiles(COUNT));
  selected(await sync({ limits: { maxItems: 2 } }));
  const over = await sync({ documentLimits: { maxDocuments: 79 } });
  assert.equal(over.status, 'rejected');
  assert.equal(over.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.match(over.message, /have 80 documents, more than 79/);
  assert.deepEqual(state.read, [], 'nothing is read first');
});

test('what only other code than live reads is reported and never stops the sync', T, async (t) => {
  const live = placesCode({ source: 'places' });
  const waiting = placesCode({ source: 'places', path: 'gone' });
  const { state, sync, kept } = await sourceOf(t, placeFiles(3), { live, waiting, workingDocuments: waiting });
  const result = await sync();
  selected(result);
  const warnings = result.diagnostics.filter(({ severity }) => severity === 'warning');
  assert.deepEqual(
    warnings.map(({ code }) => code),
    ['SOURCE_ITEM_MISSING'],
  );
  assert.deepEqual(Object.keys(await kept(result)), [ROOT]);
  state.configs = { live: waiting, waiting: null };
  state.documents = {};
  assert.equal((await sync()).code, 'SOURCE_ITEM_MISSING', 'live code decides');
});

test('a sync of one page stays one while only other code reads documents, and keeps them', T, async (t) => {
  const waiting = placesCode({ source: 'places' });
  const { state, site, sync, kept } = await sourceOf(t, placeFiles(3), { live: null, waiting });
  state.configs.live = placesCode({ source: 'another' });
  const first = await sync();
  selected(first);
  state.about = 'about-2';
  state.documents[`${ROOT}/place-1/en.md`] = english('Granite Bridge');
  const scoped = await sync({ scope: { kind: 'items', nativeIds: ['about'] } });
  assert.ok(['selected', 'unchanged'].includes(scoped.status), JSON.stringify(scoped));
  assert.equal(scoped.scope.fallback, null);
  assert.deepEqual([state.pages, state.read], [['about'], []]);
  assert.deepEqual(await kept(scoped), await kept(first));
  const tables = siteTables(site, { places: { snapshot: scoped.snapshot } });
  const table = await tables.read(waiting.collections.get('events'), waiting.models.get('event'));
  assert.equal(table.rows.length, 3);
});

test('a file that is no document of a configured language refuses the collection, and is not read', T, async (t) => {
  const { state, sync } = await sourceOf(t, { ...placeFiles(2), [`${ROOT}/place-1/photo.png`]: 'PNG' });
  const result = await sync();
  assert.equal(result.code, 'INPUT_INVALID');
  assert.match(result.message, /place-1\/photo\.png: expected a Markdown document/);
  assert.deepEqual(state.read, []);
});

test('a snapshot without the documents that code declares is not opened', T, async (t) => {
  const documents = { ...placeFiles(2) };
  const { state, site, registry, sync } = await sourceOf(t, documents, { live: null, waiting: null });
  state.documents = {};
  selected(await sync());
  const roots = new Map([['places', [ROOT]]]);
  const options = { registry, persistIdentity: false, publishedPages: NO_PUBLISHED, documentRoots: roots };
  await assert.rejects(resolveContentRoot(site, options), { code: 'COLLECTION_NEEDS_SYNC' });
  state.documents = documents;
  state.configs = { live: null, waiting: null, workingDocuments: placesCode({ source: 'places' }) };
  selected(await sync());
  await (await resolveContentRoot(site, options)).dispose();
});

test('changed, new and removed documents wait as edits, without a read', T, async (t) => {
  const { state, sync, pending } = await sourceOf(t, placeFiles(COUNT));
  const waiting = async () => {
    state.read.length = 0;
    const answer = await pending();
    assert.equal(answer.status, 'ok', JSON.stringify(answer));
    assert.deepEqual(state.read, []);
    return Object.fromEntries(answer.changes.map(({ path, kind, table }) => [path, `${kind} ${table}`]));
  };
  selected(await sync());
  assert.deepEqual(await waiting(), {});
  state.documents[`${ROOT}/place-3/en.md`] = english('Cedar Bridge');
  state.documents[`${ROOT}/lake/en.md`] = english('Lake');
  delete state.documents[`${ROOT}/place-4/fr.md`];
  assert.deepEqual(await waiting(), {
    [`${ROOT}/lake/en.md`]: 'new true',
    [`${ROOT}/place-3/en.md`]: 'changed true',
    [`${ROOT}/place-4/fr.md`]: 'removed true',
  });
  state.documents = {};
  assert.deepEqual(await waiting(), { [ROOT]: 'unknown true' });
});

test(
  'a document with the mark of a closed block stops the sync of a site with `readers`, and of no other',
  T,
  async (t) => {
    const readers = { right: 'club.read' };
    const documents = { ...placeFiles(2), [`${ROOT}/place-1/en.md`]: english('Bridge {access=club.read}') };
    const live = placesCode({ source: 'places' });
    const { state, sync } = await sourceOf(t, documents, { live, waiting: null });
    selected(await sync());
    state.configs = { live: { ...live, readers }, waiting: null };
    const refused = await sync();
    assert.notEqual(refused.status, 'selected');
    const told = JSON.stringify(refused);
    assert.match(told, /ACCESS_UNSUPPORTED/);
    assert.match(told, /collection \\?"events\\?": place-1\/en\.md:7: field name has the mark of a closed block/);
    // Code that only waits is a warning, and its `readers` count though the collection is the one of live code.
    state.configs = { live, waiting: { ...live, readers } };
    const waiting = await sync();
    selected(waiting);
    const warned = waiting.diagnostics.filter(({ code }) => code === 'ACCESS_UNSUPPORTED');
    assert.deepEqual(
      warned.map(({ severity }) => severity),
      ['warning'],
    );
  },
);
