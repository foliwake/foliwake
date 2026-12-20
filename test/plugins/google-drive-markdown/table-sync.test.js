// A collection reading a CSV file of a Google Drive folder, through the REAL engine (structured-content.md §5.5): the
// sync of a google-drive-markdown source reads the file its collections name from the fake Drive (served over HTTPS
// on 127.0.0.1 under the real Google host names), keeps it as a raw table beside the snapshot and derives it at
// once. A file only the waiting code names that is missing is a warning; one the live code names fails the sync.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readManifest } from '../../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, makeWorkspace } from '../../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, makeDrive, makeServiceAccount, page } from './helpers.js';

const T = { timeout: 60_000 };
const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const CSV = 'id,title,notes\nnsw-1788,New South Wales,private\nqld-1859,Queensland,x\n';

/** The code: `events` reads `from` of the source `lessons`. */
function codeOf(from = 'data/events.csv') {
  const fields = ['id', 'title'].map((name) => ({ name, type: 'string', public: true }));
  const model = parseModel('event', JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields }));
  const rows = { acknowledge: 'every row of events is public' };
  const config = { schema: 'foliwake-collection/1', model: 'event', from: { source: 'lessons', path: from }, rows };
  return checkCollectionSite([model], [parseCollection('events', JSON.stringify(config))]);
}

let ws;
let site;
let registry;
let server;
let restore;
const ledger = new HostLedger({ dir: null });

before(async () => {
  ws = await makeWorkspace();
  const tree = new DriveTree({
    'index.md': page('lessons-home', 'Lessons', 'Start here.', { path: '/lessons' }),
    'data/events.csv': CSV,
  });
  const drive = makeDrive(tree, SA);
  server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
  restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
  const registryPath = path.join(ws, 'foliwake.plugins.json');
  await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
  const settings = { auth: 'service-account', folderId: tree.root };
  const lessons = {
    id: 'lessons',
    plugin: 'google-drive-markdown',
    owns: ['/lessons'],
    settings,
    credentials: { serviceAccountKey: 'DRIVE_SA_KEY' },
  };
  const content = { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } };
  site = { ...makeSite({ dir: ws, registry, sources: [content, lessons] }), dbPath: dbIn(ws) };
});

after(async () => {
  restore?.();
  await server?.close();
  await cleanupAll();
});

/** A sync of the Drive source under these codes; `written`: the versions it derived. */
async function sync(configs) {
  const written = [];
  const result = await syncSource(site, 'lessons', {
    registry,
    publishedPages: NO_PUBLISHED,
    minFreeBytes: 0,
    hostLedger: ledger,
    network: loopbackNetwork,
    env,
    incremental: false,
    collections: async () => configs,
    collectionVersions: async (derived) => void written.push(derived),
  });
  return { result, written };
}

const codes = (result, severity) => result.diagnostics.filter((d) => d.severity === severity).map((d) => d.code);

test('a collection reads a Drive CSV file: a raw table beside the snapshot, derived at once', T, async () => {
  const { result, written } = await sync({ live: codeOf(), waiting: null });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const manifest = await readManifest(site, 'lessons', result.snapshot);
  assert.deepEqual(Object.keys(manifest.tables), ['data/events.csv']);
  assert.ok(!Object.keys(manifest.files).some((file) => file.endsWith('.csv')), 'a table file is no snapshot file');
  assert.equal(written.length, 1);
  assert.equal(written[0].version.record.count, 2);
});

test('a Drive file only the waiting code names is missing: a warning, live is selected', T, async () => {
  const { result, written } = await sync({ live: codeOf(), waiting: codeOf('data/waiting.csv') });
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  assert.ok(codes(result, 'warning').includes('COLLECTION_TABLE_MISSING'), JSON.stringify(result.diagnostics));
  assert.equal(written.length, 1, 'only the live version');
});

test('a Drive file the live code names is missing: the sync selects nothing', T, async () => {
  const { result } = await sync({ live: codeOf('data/gone.csv'), waiting: null });
  assert.notEqual(result.status, 'selected');
  assert.ok(codes(result, 'error').includes('COLLECTION_TABLE_MISSING'), JSON.stringify(result.diagnostics));
});
