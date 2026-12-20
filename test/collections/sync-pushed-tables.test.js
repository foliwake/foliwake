// Table files pushed from a project folder (structured-content.md §5.4, §5.5): a `cli-push` source keeps the
// `.csv`, `.json` and `.jsonl` files a push carries, its sync reads the ones the site's collections name as raw
// tables beside the snapshot (never among its files or under media/), and a page referencing an entity previews.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { siteTables } from '../../dist/collections/table-source.js';
import { pushedPath } from '../../dist/core/sources/push-schema.js';
import { readSourceInputs } from '../../dist/operations/source-inputs.js';
import { storePush } from '../../dist/operations/pushed-content.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { readManifest, readSelection, resolveContentRoot, snapshotDir } from '../../dist/sources/snapshots.js';
import { secretMatcher } from '../../dist/tabular/site-secrets.js';
import { cleanupAll, commitCode, git, makeWorkspace, open } from '../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../sources/helpers.js';

const T = { timeout: 180_000 };
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', public: true },
  ],
  display: { label: 'title' },
};

/** One collection per table format, all of the model `event`. */
const FROM = { events: 'data/events.json', lines: 'data/lines.jsonl', rows: 'data/rows.csv' };

const collectionOf = (name, from) => ({
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { path: from },
  rows: { acknowledge: `every row of ${name} is public` },
});

const CODE = checkCollectionSite(
  [parseModel('event', JSON.stringify(MODEL))],
  Object.entries(FROM).map(([name, from]) => parseCollection(name, JSON.stringify(collectionOf(name, from)))),
);

const PAGE = [
  '---',
  'id: history',
  'path: /history',
  'title: History',
  '---',
  '',
  '# History',
  '',
  'In `events:qld-1859`, `lines:wa-1829` and `rows:nsw-1788` it began.',
  '',
].join('\n');

/** The files of one push: the page and a table file of each format. */
const PUSHED = {
  'history.md': PAGE,
  'data/events.json': JSON.stringify([{ id: 'qld-1859', title: 'Queensland', notes: 'private' }]),
  'data/lines.jsonl': `${JSON.stringify({ id: 'wa-1829', title: 'Western Australia' })}\n`,
  'data/rows.csv': 'id,title,notes\nnsw-1788,New South Wales,private\n',
};

let registry;
before(async () => {
  registry = await loadRegistry({ env: {} });
});
after(cleanupAll);

/** The code workspace with the model and the collections, and a site whose only source is filled by pushes. */
async function pushedSite() {
  const ws = await makeWorkspace({ content: false });
  await mkdir(path.join(ws, 'models'));
  await mkdir(path.join(ws, 'collections'));
  await writeFile(path.join(ws, 'models', 'event.json'), JSON.stringify(MODEL));
  for (const [name, from] of Object.entries(FROM)) {
    await writeFile(path.join(ws, 'collections', `${name}.json`), JSON.stringify(collectionOf(name, from)));
  }
  git(ws, 'add', 'models', 'collections');
  commitCode(ws, 'collections');
  const root = path.join(ws, 'pushed', 'content', 'current');
  const sources = [{ id: 'content', plugin: 'cli-push', owns: ['/'], settings: { root } }];
  return { ws, root, site: makeSite({ dir: ws, registry, sources }) };
}

/** Stores the files as the server stores a push: every path passes the push schema first. */
async function push(root, files) {
  const list = Object.entries(files).map(([file, text]) => ({
    path: pushedPath.parse(file),
    bytes: Buffer.from(text),
  }));
  const digest = createHash('sha256')
    .update(JSON.stringify(Object.keys(files)))
    .digest('hex');
  await storePush(root, list, digest);
}

async function sync(site, extra = {}) {
  return syncSource(site, 'content', {
    registry,
    publishedPages: NO_PUBLISHED,
    minFreeBytes: 0,
    collections: async () => ({ live: CODE, waiting: null }),
    collectionVersions: async () => {},
    ...extra,
  });
}

/** A publisher over the selected snapshot: its pages and, through the reading, its tables. */
async function publisherOver(ws, store, site) {
  const content = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: NO_PUBLISHED });
  const collections = { tables: (pinned) => siteTables(site, pinned), secrets: async () => secretMatcher([]) };
  const options = { dbPath: site.dbPath, contentRoot: content.root, sourceRoots: content.sourceRoots, collections };
  const publisher = await open(ws, store, options);
  return { publisher, close: async () => (publisher.close(), await content.dispose()) };
}

/** The HTML of the page at /history in a preview release. */
async function previewedHtml(store, siteRelease) {
  const json = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
  const sr = await json(`preview/site-releases/${siteRelease}.json`);
  const entry = (await json(`preview/content-releases/${sr.content_release}.json`)).entries['/history'];
  assert.ok(entry.metadata.entities, 'the page is bound');
  return (await store.get(`preview/blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
}

test('a push accepts the three table file formats', () => {
  for (const file of Object.values(FROM)) assert.equal(pushedPath.safeParse(file).success, true, file);
});

test('pushed table files are read by the sync, kept as raw tables, and an entity previews', T, async () => {
  const { ws, root, site } = await pushedSite();
  await push(root, PUSHED);
  const synced = await sync(site);
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));

  const selection = await readSelection(site, 'content');
  const manifest = await readManifest(site, 'content', selection.snapshot);
  assert.deepEqual(Object.keys(manifest.tables).sort(), Object.values(FROM).sort());
  const isTable = (file) => /\.(csv|json|jsonl)$/.test(file);
  assert.ok(!Object.keys(manifest.files).some(isTable), 'a table file is no snapshot file');
  const kept = await readdir(path.join(snapshotDir(site, 'content', selection.snapshot), 'files'), { recursive: true });
  assert.ok(!kept.some(isTable), 'nothing of a table file among the files or under media/');

  const { createMemoryStore } = await import('../../dist/store/memory.js');
  const store = createMemoryStore();
  const first = await open(ws, store, { dbPath: site.dbPath }); // the code with the collections goes live first
  try {
    done(await first.init({ requestedBy: 'test' }));
  } finally {
    first.close();
  }
  const previewing = await publisherOver(ws, store, site);
  try {
    const reviewed = await previewing.publisher.preview({ requestedBy: 'test', inputs: await readSourceInputs(site) });
    done(reviewed);
    const html = await previewedHtml(store, reviewed.siteRelease);
    assert.match(html, /data-ref="events:qld-1859"[^>]*>Queensland<\/span>/);
    assert.match(html, /data-ref="lines:wa-1829"[^>]*>Western Australia<\/span>/);
    assert.match(html, /data-ref="rows:nsw-1788"[^>]*>New South Wales<\/span>/);
    assert.ok(!html.includes('private'), 'an unmapped column is never read');
  } finally {
    await previewing.close();
  }
});

test('a pushed table file the live code names and the push lacks fails the sync', T, async () => {
  const { root, site } = await pushedSite();
  const { 'data/rows.csv': _missing, ...rest } = PUSHED;
  await push(root, rest);
  const synced = await sync(site);
  assert.notEqual(synced.status, 'selected');
  const codes = synced.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
  assert.ok(codes.includes('COLLECTION_TABLE_MISSING'), JSON.stringify(synced.diagnostics));
});

test('a pushed page that links a collection input as a data file is refused', T, async () => {
  const { root, site } = await pushedSite();
  const linking = PAGE.replace('it began.', 'it began. [The table](data/events.json)');
  await push(root, { ...PUSHED, 'history.md': linking });
  const synced = await sync(site, { dataExtensions: ['.json'] });
  assert.notEqual(synced.status, 'selected');
  const codes = synced.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('CONTENT_DATA_IS_COLLECTION_INPUT'), JSON.stringify(synced.diagnostics));
});
