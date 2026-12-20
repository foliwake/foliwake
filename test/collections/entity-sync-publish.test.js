// A reviewed publication of a bound page across a real Git sync (structured-content.md §6.7): pages and tables come
// from snapshots of a git-markdown source. A commit that changes only the table is synced between the preview and
// the publication: the selected snapshot changes, its page inputs do not, and the page goes live with the values
// it was reviewed with. A commit that changes the page is still refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { tableOnlyChange } from '../../dist/collections/snapshot-change.js';
import { siteTables } from '../../dist/collections/table-source.js';
import { readSourceInputs } from '../../dist/operations/source-inputs.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { secretMatcher } from '../../dist/tabular/site-secrets.js';
import { startForge } from '../plugins/git-markdown/forge.js';
import { installed } from '../plugins/git-markdown/helpers.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open } from '../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../sources/helpers.js';

const T = { timeout: 180_000 };
const PROJECT = 'acme/history';
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
const codeOf = (result) => result.error?.code ?? result.code;

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', public: true },
  ],
  display: { label: 'title' },
};
const COLLECTION = {
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { source: 'docs', path: 'data/events.json' },
  rows: { acknowledge: 'every row of events is public' },
};
const page = (body) => `---\nid: history\npath: /history\ntitle: History\n---\n\n# History\n\n${body}\n`;
const rows = (title) => JSON.stringify([{ id: 'qld-1859', title }]);

let forge;
let registry;
before(async () => {
  forge = await startForge();
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
});
after(async () => {
  await forge?.close();
  await cleanupAll();
});

/** The code workspace with the model and the collection, and a site whose source is the forge's repository. */
async function gitSite() {
  const ws = await makeWorkspace();
  await mkdir(path.join(ws, 'models'));
  await mkdir(path.join(ws, 'collections'));
  await writeFile(path.join(ws, 'models', 'event.json'), JSON.stringify(MODEL));
  await writeFile(path.join(ws, 'collections', 'events.json'), JSON.stringify(COLLECTION));
  git(ws, 'add', 'models', 'collections');
  commitCode(ws, 'collections');
  const settings = { repository: `https://github.com/${PROJECT}`, branch: 'main', subfolder: 'content' };
  const site = makeSite({
    dir: ws,
    registry,
    sources: [{ id: 'docs', plugin: 'git-markdown', owns: ['/'], settings }],
  });
  return { ws, site };
}

const CODE = checkCollectionSite(
  [parseModel('event', JSON.stringify(MODEL))],
  [parseCollection('events', JSON.stringify(COLLECTION))],
);

async function sync(site) {
  const synced = await syncSource(site, 'docs', {
    registry,
    publishedPages: NO_PUBLISHED,
    minFreeBytes: 0,
    hostLedger: new HostLedger({ dir: null }),
    testSeams: { acquisition: forge.seam },
    acquisition: { idleMs: 5000 },
    collections: async () => ({ live: CODE, waiting: null }),
    collectionVersions: async () => {},
  });
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
  return readSourceInputs(site);
}

/** A publisher over the selected snapshots: their pages and, through the reading, their tables. */
async function publisherOver(ws, store, site) {
  const content = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: NO_PUBLISHED });
  const collections = {
    tables: (pinned) => siteTables(site, pinned),
    secrets: async () => secretMatcher([]),
    tableOnlyChange: (source, reviewed, now) => tableOnlyChange(site, source, reviewed, now),
  };
  const options = { dbPath: site.dbPath, contentRoot: content.root, sourceRoots: content.sourceRoots, collections };
  const publisher = await open(ws, store, options);
  return { publisher, close: async () => (publisher.close(), await content.dispose()) };
}

/** The ID of the page at /history in a preview release. */
async function previewedPage(store, siteRelease) {
  const json = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
  const sr = await json(`preview/site-releases/${siteRelease}.json`);
  const entry = (await json(`preview/content-releases/${sr.content_release}.json`)).entries['/history'];
  assert.ok(entry.metadata.entities, 'the page is bound');
  return entry.page_id;
}

async function liveHtml(store) {
  const { cr } = await live(store);
  const entry = cr.entries['/history'];
  return (await store.get(`blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
}

test('a table-only Git sync between preview and publication changes nothing that goes live', T, async () => {
  await forge.repos.create(PROJECT, {
    'content/history.md': page('In `events:qld-1859` it began.'),
    'content/data/events.json': rows('Queensland'),
  });
  const { ws, site } = await gitSite();
  const { createMemoryStore } = await import('../../dist/store/memory.js');
  const store = createMemoryStore();
  const first = await open(ws, store, { dbPath: site.dbPath }); // the code with the collection goes live first
  try {
    done(await first.init({ requestedBy: 'test' }));
  } finally {
    first.close();
  }
  const reviewedInputs = await sync(site);
  const previewing = await publisherOver(ws, store, site);
  const reviewed = await previewing.publisher.preview({ requestedBy: 'test', inputs: reviewedInputs });
  done(reviewed);
  const pageId = await previewedPage(store, reviewed.siteRelease); // the engine assigns IDs to synced pages
  await previewing.close();

  await forge.repos.commit(PROJECT, { 'content/data/events.json': rows('Queensland, after the review') });
  const tableOnly = await sync(site);
  assert.notEqual(tableOnly.docs.snapshot, reviewedInputs.docs.snapshot, 'the sync selected another snapshot');
  const publishing = await publisherOver(ws, store, site);
  try {
    const expect = { preview: reviewed.siteRelease };
    done(await publishing.publisher.publish({ pages: [pageId], requestedBy: 'test', expect, inputs: tableOnly }));
    assert.match(await liveHtml(store), /data-ref="events:qld-1859"[^>]*>Queensland<\/span>/);
  } finally {
    await publishing.close();
  }

  await forge.repos.commit(PROJECT, { 'content/history.md': page('In `events:qld-1859` it began, edited.') });
  const pageChange = await sync(site);
  const refusing = await publisherOver(ws, store, site);
  try {
    const expect = { preview: reviewed.siteRelease };
    const request = { pages: [pageId], requestedBy: 'test', expect, inputs: pageChange };
    const refused = await refusing.publisher.publish(request);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.match(refused.message, /Source "docs" changed since the preview/);
  } finally {
    await refusing.close();
  }
});
