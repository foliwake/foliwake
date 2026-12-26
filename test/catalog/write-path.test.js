// The engine has one way to a catalog commit: the writer that `openSiteCatalog(...).write` hands to its work
// (src/catalog/site-catalog.ts), under the site's state lease and binding check. Held here on the resolved import graph
// of the repository, whatever syntax an import has: the one function that makes a catalog with a commit is taken by one
// file; no file outside src/catalog imports past its index, but for two leaves without a write; one file of the
// package calls a store's writes; and what the index exports has no commit. What the fence itself does:
// test/core/catalog-write-fence.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import * as catalog from '../../dist/catalog/index.js';
import { newCatalogProcess } from '../../dist/catalog/journal/catalog.js';
import { stateBindingPath, stateBindingRecord } from '../../dist/sites/binding-records.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { ROOT } from '../core/code-shape.js';
import { resolvedEdgesOf, sourceFiles } from '../core/import-graph.js';
import { createPicture, request } from './journal-helpers.js';

const INSIDE = 'src/catalog/';
/** What may be imported from outside: the index, the store keys, and what a storage shows of a catalog (reads). */
const OPEN = ['src/catalog/index.ts', 'src/catalog/journal/keys.ts', 'src/catalog/journal/presence.ts'];
/** The file with `openCatalog`, and the only one that takes it. */
const JOURNAL = 'src/catalog/journal/catalog.ts';
const FENCED = 'src/catalog/site-catalog.ts';
/** The commit protocol inside the journal: who may start one, and who may write to a store. */
const PROTOCOL = {
  'src/catalog/journal/commit.ts': [JOURNAL, 'src/catalog/journal/reconcile.ts'],
  'src/catalog/journal/bootstrap.ts': ['src/catalog/journal/commit.ts'],
  'src/catalog/journal/io.ts': [
    'src/catalog/journal/bootstrap.ts',
    'src/catalog/journal/carry.ts',
    'src/catalog/journal/commit.ts',
    'src/catalog/journal/ordinary.ts',
    'src/catalog/journal/reader.ts',
    'src/catalog/journal/reconcile.ts',
    'src/catalog/journal/status.ts',
    'src/catalog/journal/stored.ts',
    'src/catalog/journal/walk.ts',
  ],
};
const WRITES = /\.(putCreateOnly|putIfMatch|putStreamCreateOnly)\(/;

/** Every import of the engine and its packages that lands in the catalog. */
const edges = ['src', 'packages', 'plugins']
  .flatMap(sourceFiles)
  .flatMap((file) => resolvedEdgesOf(file).map((edge) => ({ from: file, names: edge.names, to: edge.to?.file ?? '' })))
  .filter(({ to }) => to.startsWith(INSIDE));

const importersOf = (file) => [...new Set(edges.filter(({ to }) => to === file).map(({ from }) => from))].sort();

test('no file outside the catalog reaches past its index', () => {
  const past = edges.filter(({ from, to }) => !from.startsWith(INSIDE) && !OPEN.includes(to));
  assert.deepEqual(past, []);
  assert.ok(importersOf(OPEN[0]).length > 0, 'the graph finds the imports of the index');
});

test('one file takes the function that makes a catalog with a commit', () => {
  // `names` is null for an import of everything.
  const takes = ({ to, names }) => to === JOURNAL && (names === null || names.includes('openCatalog'));
  assert.deepEqual(
    edges.filter(takes).map(({ from }) => from),
    [FENCED],
  );
});

test('the commit protocol is started, and a store is written, only where it is listed', async () => {
  for (const [file, importers] of Object.entries(PROTOCOL)) assert.deepEqual(importersOf(file), importers, file);
  const writers = [];
  for (const file of sourceFiles('src/catalog')) {
    if (WRITES.test(await readFile(path.join(ROOT, file), 'utf8'))) writers.push(file);
  }
  assert.deepEqual(writers, ['src/catalog/journal/io.ts']);
});

const TARGET = 'memory:one';

async function withSite(work) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-catalog-site-'));
  const dbPath = path.join(stateDir, 'publisher.sqlite');
  const site = {
    org: 'default',
    id: 'one',
    store: createMemoryStore(),
    storageTarget: TARGET,
    entryTarget: async () => TARGET,
    stateDir,
    dbPath,
  };
  try {
    await work(site);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

const bind = ({ id, stateDir, storageTarget }, createdAt = '2026-01-05T09:00:00Z') => {
  const record = stateBindingRecord({ site: id, storageTarget, createdAt });
  return writeFile(stateBindingPath(stateDir), JSON.stringify(record));
};

test('the index gives no commit but inside `write`, and a writer ends with its work', async () => {
  assert.equal('openCatalog' in catalog, false);
  await withSite(async (site) => {
    await bind(site);
    const opened = catalog.openSiteCatalog(site);
    assert.deepEqual(Object.keys(opened).sort(), ['itemAfter', 'read', 'status', 'write']);
    const asked = request([createPicture({ org: 'default', site: 'one' }, 'one')]);
    const kept = await opened.write(async (writer) => {
      assert.equal((await writer.commit(asked)).result, 'applied');
      return writer;
    });
    await assert.rejects(kept.commit(asked), /has ended/);
    await assert.rejects(kept.read(), /has ended/);
  });
});

test('a site whose state is not bound to its storage writes nothing', async () => {
  await withSite(async (site) => {
    const written = catalog.openSiteCatalog(site).write((writer) => writer.read());
    await assert.rejects(written, { code: 'SITE_NOT_ADOPTED' });
  });
});

/** The four calls of a site's catalog, each with what it answers when it is let through. */
const CALLS = {
  read: (opened) => opened.read(),
  status: (opened, { id }) => opened.status(id, null),
  itemAfter: (opened) => opened.itemAfter('as_00000000000000000000', 1),
  write: (opened, asked) => opened.write((writer) => writer.commit(asked)),
};
const codeOf = (work) =>
  work.then(
    () => 'answered',
    (error) => error.code,
  );

/** What stands in the way of a call: `before` it is made, or `during` it, as the store is first read. */
const IN_THE_WAY = {
  'the entry names other storage': {
    make: (site) => (site.entryTarget = async () => 'memory:two'),
    code: 'STORAGE_MOVED',
  },
  'the entry cannot be read': {
    make: (site) => (site.entryTarget = () => Promise.reject(Object.assign(new Error('test'), { code: 'EIO' }))),
    code: 'EIO',
  },
  'the binding names other storage': {
    make: (site) => bind({ ...site, storageTarget: 'memory:two' }),
    code: 'STORAGE_MOVED',
  },
  'the binding cannot be read': {
    make: (site) => writeFile(stateBindingPath(site.stateDir), '{'),
    code: 'SITE_STATE_CONFLICT',
  },
  'the site left the storage and came back': {
    make: (site) => bind(site, '2026-01-06T09:00:00Z'),
    code: 'STORAGE_MOVED',
    only: 'during',
  },
};
for (const [what, { make, code, only }] of Object.entries(IN_THE_WAY)) {
  for (const when of ['before', 'during']) {
    if (only !== undefined && only !== when) continue;
    test(`no call answers when ${what}, ${when} it`, async () => {
      for (const [name, call] of Object.entries(CALLS)) {
        // A write holds the lease, and the one check inside it is enough: nothing of this changes under the lease.
        if (name === 'write' && when === 'during') continue;
        await withSite(async (site) => {
          await bind(site);
          const get = site.store.get;
          if (when === 'before') await make(site);
          else site.store = { ...site.store, get: async (...args) => (await make(site), get(...args)) };
          const live = { ...site, entryTarget: () => site.entryTarget() };
          const process = newCatalogProcess();
          const opened = catalog.openSiteCatalog(live, { process });
          const asked = request([createPicture({ org: 'default', site: 'one' }, 'one')]);
          assert.equal(await codeOf(call(opened, asked)), code, name);
        });
      }
    });
  }
}
