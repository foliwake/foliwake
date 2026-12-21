// The steps of the structured-content bench, end to end through the engine's real paths: a sync of the Markdown
// source (pages and tables into a snapshot), a preview and a publication of every page, then one changed row: its
// sync, the marking of "data updated" pages (usage index cold, then warm), a preview and a reviewed publication of
// the marked pages; a row edit no page shows; a publication of an unrelated page. Every step is timed; sizes are
// measured against the limits. Nothing here is a test: the caller asserts.
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { entryDigest } from '@foliwake/versioned-repository/foliwake-records';

import { NO_PUBLISHED, makeSite } from '../../../test/sources/helpers.js';
import { readCollectionConfigs } from '../../../dist/collections/code-configs.js';
import { tableOnlyChange } from '../../../dist/collections/snapshot-change.js';
import { collectionStatus } from '../../../dist/collections/status.js';
import { siteTables } from '../../../dist/collections/table-source.js';
import { writeVersion } from '../../../dist/collections/version-store.js';
import { readSourceInputs } from '../../../dist/operations/source-inputs.js';
import { createPublisher } from '../../../dist/publish/index.js';
import { DEFAULT_MAX_RECORD_BYTES } from '../../../dist/publish/size-gate.js';
import { openStore } from '../../../dist/store/index.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { resolveContentRoot } from '../../../dist/sources/snapshots.js';
import { secretMatcher } from '../../../dist/tabular/site-secrets.js';
import { eventsOf, folderOf, PAGE_SOURCES, pageId, pagePath, writeBenchSite, writeTables } from './site.mjs';

const done = (what, result) => {
  if (!['committed', 'done'].includes(result.state))
    throw new Error(`${what}: ${JSON.stringify(result).slice(0, 2000)}`);
  return result;
};

/** Times `work`, keeps the milliseconds under `name`, and returns its result. */
async function timed(times, name, work) {
  const started = performance.now();
  const result = await work();
  times[name] = Math.round(performance.now() - started);
  return result;
}

async function json(store, key) {
  const object = await store.get(key);
  return object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
}

/** A channel's content release: its entries by path, its HTML contract and its size in bytes. */
async function channelRecord(store, channel) {
  const prefix = channel === 'preview' ? 'preview/' : '';
  const ref = await json(store, `refs/${channel}.json`);
  const sr = await json(store, `${prefix}site-releases/${ref.site_release}.json`);
  const object = await store.get(`${prefix}content-releases/${sr.content_release}.json`);
  const record = JSON.parse(object.body.toString('utf8'));
  const byPath = new Map(Object.entries(record.entries));
  const { html_contract: htmlContract } = record;
  return { siteRelease: ref.site_release, bytes: object.body.length, entries: byPath, htmlContract };
}

/** What a publisher reads collections with: the tables of the snapshots an operation pinned. */
function readingOf(site) {
  return {
    tables: (pinned) => siteTables(site, pinned),
    secrets: async () => secretMatcher([]),
    tableOnlyChange: (source, reviewed, now) => tableOnlyChange(site, source, reviewed, now),
  };
}

async function openBench(dir, shape) {
  const written = await writeBenchSite(dir, shape);
  const registry = await loadRegistry({ env: {} });
  const site = { ...makeSite({ dir, sources: written.sources, registry, id: 'bench' }), collections: true };
  const store = openStore(written.storeConfig);
  return { dir, shape, names: written.names, registry, site, store, reading: readingOf(site) };
}

async function publisherOver(bench) {
  const { site, registry, store, dir } = bench;
  const content = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: NO_PUBLISHED });
  const options = { store, dbPath: site.dbPath, cwd: dir, settleDelayMs: 0, collections: bench.reading };
  const publisher = await createPublisher({ ...options, contentRoot: content.root, sourceRoots: content.sourceRoots });
  return { publisher, close: async () => (publisher.close(), await content.dispose()) };
}

async function withPublisher(bench, work) {
  const opened = await publisherOver(bench);
  try {
    return await work(opened.publisher);
  } finally {
    await opened.close();
  }
}

/** Syncs the sources (default: every page source) and answers the inputs of an operation over them. */
async function sync(bench, sources = PAGE_SOURCES) {
  const { site, registry, store } = bench;
  const configs = await readCollectionConfigs(store);
  const collectionVersions = (derived) => writeVersion(store, derived);
  const options = { registry, publishedPages: NO_PUBLISHED, collections: async () => configs, collectionVersions };
  for (const source of sources) {
    const result = await syncSource(site, source, options);
    if (result.status !== 'selected') throw new Error(`sync: ${JSON.stringify(result.diagnostics).slice(0, 2000)}`);
  }
  return readSourceInputs(site);
}

async function init(bench) {
  const { site, store, dir } = bench;
  const publisher = await createPublisher({ store, dbPath: site.dbPath, cwd: dir, settleDelayMs: 0 });
  try {
    done('init', await publisher.init({ requestedBy: 'bench' }));
  } finally {
    publisher.close();
  }
}

const preview = (bench, inputs, pages) =>
  withPublisher(bench, async (p) => done('preview', await p.preview({ requestedBy: 'bench', inputs, pages })));

const publish = (bench, inputs, pages, siteRelease) =>
  withPublisher(bench, async (p) =>
    done('publish', await p.publish({ requestedBy: 'bench', inputs, pages, expect: { preview: siteRelease } })),
  );

/** Page bodies and media: what marking must never read (`preview/blobs/…`, `blobs/…`, `media/…`). */
const PAGE_OBJECT = /^(preview\/)?(blobs|media)\//;

/** The store as status reads it, counting every read and the page objects among them. */
function countingReads(store) {
  const reads = { total: 0, pageObjects: 0 };
  const count =
    (read) =>
    async (key, ...rest) => {
      reads.total += 1;
      if (PAGE_OBJECT.test(key)) reads.pageObjects += 1;
      return read(key, ...rest);
    };
  const view = {
    get: count(store.get.bind(store)),
    head: count(store.head.bind(store)),
    putCreateOnly: store.putCreateOnly.bind(store),
  };
  return { view, reads };
}

/** The status of the preview, and the store reads it made. */
async function status(bench) {
  const { view, reads } = countingReads(bench.store);
  const result = await collectionStatus(bench.reading, view, 'preview');
  return { ...result, reads };
}

/** The paths of the pages that show event `key`: those whose two events include it, and the page of 2 000 uses. */
function pagesShowing(key, { pages, entities }) {
  const paths = [];
  for (let i = 0; i < pages; i++) if (eventsOf(i, entities).includes(key)) paths.push(pagePath(i));
  return [...paths, '/data/cap'].sort();
}

/** The page IDs of these paths in a record (pages of a second source have IDs the engine makes). */
const idsOf = (record, paths) => paths.map((at) => record.entries.get(at).page_id);

/** Writes the tables again with these rows edited, by key. */
async function editRows(bench, edit) {
  await writeTables(path.join(bench.dir, 'data'), { ...bench.shape, names: bench.names }, edit);
}

const RENAMED = { e00010: { title: 'Event 10, renamed' } };

/** Entry digests (body, metadata) of every page by path, to tell which entries an operation changed. */
/** The production entry digest of every page by path. */
function digests(record) {
  return new Map([...record.entries].map(([at, entry]) => [at, entryDigest(entry, record.htmlContract)]));
}

/** The paths whose entry was added, removed or changed between two records. */
function changedEntries(before, after) {
  const [a, b] = [digests(before), digests(after)];
  const paths = new Set([...a.keys(), ...b.keys()]);
  return [...paths].filter((at) => a.get(at) !== b.get(at)).sort();
}

/** The binding sizes of the two pages at the caps: the most uses, and every collection under long names. */
async function capSizes(bench, record) {
  const cap = record.entries.get('/data/cap').metadata.entities;
  const uses = await bench.store.get(`bindings/v1/entities/uses/${cap.uses.slice('sha256:'.length)}.json`);
  const names = record.entries.get('/data/names').metadata.entities;
  return {
    capUses: JSON.parse(uses.body.toString('utf8')).uses.length,
    capUsesRecordBytes: uses.body.length,
    namesCollections: Object.keys(names.versions).length,
    namesBindingBytes: Buffer.byteLength(JSON.stringify(names)),
  };
}

async function firstRelease(bench, times) {
  await timed(times, 'init', () => init(bench));
  const inputs = await timed(times, 'syncAll', () => sync(bench));
  const previewed = await timed(times, 'previewAll', () => preview(bench, inputs));
  const record = await channelRecord(bench.store, 'preview');
  const all = [...record.entries.values()].map((entry) => entry.page_id);
  await timed(times, 'publishAll', () => publish(bench, inputs, all, previewed.siteRelease));
  return record;
}

async function oneChangedRow(bench, times, sizes) {
  const key = 'e00010';
  const expected = pagesShowing(key, bench.shape);
  await editRows(bench, RENAMED);
  const inputs = await timed(times, 'syncOneRow', () => sync(bench, ['data']));
  const cold = await timed(times, 'markCold', () => status(bench));
  const warm = await timed(times, 'markWarm', () => status(bench));
  const marked = warm.pages.marked.map((page) => page.path).sort();
  const before = await channelRecord(bench.store, 'preview');
  const ids = idsOf(before, marked);
  const previewed = await timed(times, 'previewMarked', () => preview(bench, inputs, ids));
  const after = await channelRecord(bench.store, 'preview');
  await timed(times, 'publishMarked', () => publish(bench, inputs, ids, previewed.siteRelease));
  const changed = changedEntries(before, after).sort();
  sizes.usageIndexBytes = (await bench.store.get(`bindings/v1/entities/usage/${before.siteRelease}.json`)).body.length;
  const reads = { cold: cold.reads, warm: warm.reads };
  return { key, expected, marked, cold: cold.usage, warm: warm.usage, compared: warm.pages.compared, changed, reads };
}

/** A field no page shows is edited: nothing is marked, and a full preview changes no entry. */
async function unshownEdit(bench, times) {
  await editRows(bench, { ...RENAMED, e00020: { summary: 'Edited summary' } });
  const inputs = await timed(times, 'syncUnshown', () => sync(bench, ['data']));
  const marking = await timed(times, 'markUnshown', () => status(bench));
  const before = await channelRecord(bench.store, 'preview');
  await timed(times, 'previewAllAgain', () => preview(bench, inputs));
  const after = await channelRecord(bench.store, 'preview');
  const result = { marked: marking.pages.marked.length, compared: marking.pages.compared };
  return { ...result, changed: changedEntries(before, after) };
}

/** An edit of one page's own text, unrelated to the edited rows: synced, previewed and published alone. */
async function unrelatedPublish(bench, times) {
  const last = bench.shape.pages - 1;
  await appendFile(path.join(bench.dir, folderOf(last), `${pageId(last)}.md`), '\nOne more sentence.\n');
  const inputs = await timed(times, 'syncPageEdit', () => sync(bench, [folderOf(last)]));
  const live = await channelRecord(bench.store, 'live');
  const page = pagePath(last);
  const ids = idsOf(live, [page]);
  const previewed = await timed(times, 'previewUnrelated', () => preview(bench, inputs, ids));
  await timed(times, 'publishUnrelated', () => publish(bench, inputs, ids, previewed.siteRelease));
  const after = await channelRecord(bench.store, 'live');
  return { page, changed: changedEntries(live, after), liveRecordBytes: after.bytes };
}

/** Runs the bench in `dir` (an empty folder) at `shape`: { entities, places, pages }. */
export async function runCollectionsBench(dir, shape) {
  const times = {};
  const bench = await openBench(dir, shape);
  const first = await firstRelease(bench, times);
  const sizes = {
    previewRecordBytes: first.bytes,
    gateBytes: DEFAULT_MAX_RECORD_BYTES,
    ...(await capSizes(bench, first)),
  };
  const changed = await oneChangedRow(bench, times, sizes);
  const unshown = await unshownEdit(bench, times);
  const unrelated = await unrelatedPublish(bench, times);
  sizes.liveRecordBytes = unrelated.liveRecordBytes;
  const pkg = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  return { engine: pkg.version, shape, times, sizes, changed, unshown, unrelated };
}
