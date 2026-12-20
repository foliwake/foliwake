// Table files from a Git source through the real engine (registry, coordinator sync, engine acquisition against the
// forge emulator): the CSV a collection names is downloaded (its extension joins the download filter), read through
// readTableFile and kept as a raw table, never as a snapshot file. A link in the repository is refused.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readManifest, snapshotDir } from '../../../dist/sources/snapshots.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { startForge } from './forge.js';
import { installed, page, removeDir, tempDir } from './helpers.js';

const T = { timeout: 120_000 };
const PROJECT = 'acme/tables';
const SETTINGS = { repository: `https://github.com/${PROJECT}`, branch: 'demo', subfolder: 'content' };

let forge;
let registry;
const dirs = [];
before(async () => {
  forge = await startForge();
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  await forge.repos.create(
    PROJECT,
    {
      'content/about.md': page('about', 'About', 'Text.', { path: '/about' }),
      'content/data/events.csv': 'id,title\nqld-1859,Queensland\n',
    },
    { branch: 'demo' },
  );
});
after(async () => {
  await forge?.close();
  await Promise.all(dirs.map(removeDir));
});

function code(from) {
  const model = parseModel(
    'event',
    JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields: [{ name: 'id', type: 'string', public: true }] }),
  );
  const collection = parseCollection(
    'events',
    JSON.stringify({
      schema: 'foliwake-collection/1',
      model: 'event',
      from: { source: 'docs', path: from },
      rows: { acknowledge: 'every row of events is public' },
    }),
  );
  return checkCollectionSite([model], [collection]);
}

async function sync(from) {
  const dir = await tempDir('table-sync');
  dirs.push(dir);
  const sources = [{ id: 'docs', plugin: 'git-markdown', owns: ['/about'], settings: SETTINGS }];
  const site = makeSite({ dir, registry, sources });
  const result = await syncSource(site, 'docs', {
    registry,
    publishedPages: NO_PUBLISHED,
    minFreeBytes: 0,
    hostLedger: new HostLedger({ dir: null }),
    testSeams: { acquisition: forge.seam },
    acquisition: { idleMs: 5000 },
    collections: async () => ({ live: code(from), waiting: null }),
  });
  return { site, result };
}

test('a CSV a collection names is read from the pinned commit and kept beside the snapshot', T, async () => {
  const { site, result } = await sync('data/events.csv');
  assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
  const manifest = await readManifest(site, 'docs', result.snapshot);
  const digest = manifest.tables['data/events.csv'];
  assert.match(digest, /^sha256:/);
  const dir = snapshotDir(site, 'docs', result.snapshot);
  assert.deepEqual(await readdir(path.join(dir, 'tables')), [`${digest.slice(7)}.json`]);
  assert.ok(!Object.keys(manifest.files).some((f) => f.endsWith('.csv')));
});

test('a table file the commit does not have fails the live sync', T, async () => {
  const { result } = await sync('data/missing.csv');
  assert.notEqual(result.status, 'selected');
  assert.ok(
    result.diagnostics.some((d) => d.code === 'COLLECTION_TABLE_MISSING'),
    JSON.stringify(result.diagnostics),
  );
});
