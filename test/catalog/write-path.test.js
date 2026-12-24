// The engine has one way to a catalog commit: the writer that `openSiteCatalog(...).write` hands to its work
// (src/catalog/site-catalog.ts), under the site's state lease and binding check. Held here by the module boundary: no
// source file outside src/catalog imports the journal past its index, but for two leaves without a write; and what the
// index exports has no commit. What the fence itself does: test/core/catalog-write-fence.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import * as catalog from '../../dist/catalog/index.js';
import { stateBindingPath, stateBindingRecord } from '../../dist/sites/binding-records.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { createPicture, request } from './journal-helpers.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
/** What may be imported from outside: the index, the store keys, and whether a store holds a catalog (a read). */
const OPEN = ['catalog/index.js', 'catalog/journal/keys.js', 'catalog/journal/presence.js'];

test('no source file outside the catalog reaches past its index', async () => {
  const past = [];
  for (const entry of await readdir(SRC, { recursive: true, withFileTypes: true })) {
    const file = path.relative(SRC, path.join(entry.parentPath, entry.name));
    if (!entry.isFile() || !/\.tsx?$/.test(file) || file.startsWith(`catalog${path.sep}`)) continue;
    const text = await readFile(path.join(SRC, file), 'utf8');
    for (const [, target] of text.matchAll(/(?:from|import\()\s*'(\.[^']*)'/g)) {
      const imported = path
        .relative(SRC, path.resolve(SRC, path.dirname(file), target))
        .split(path.sep)
        .join('/');
      if (imported.startsWith('catalog/') && !OPEN.includes(imported)) past.push(`${file} imports ${imported}`);
    }
  }
  assert.deepEqual(past, []);
});

async function withSite(work) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-catalog-site-'));
  const dbPath = path.join(stateDir, 'publisher.sqlite');
  const site = { org: 'default', id: 'one', store: createMemoryStore(), storageTarget: 'memory:one', stateDir, dbPath };
  try {
    await work(site);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

const bind = ({ id, stateDir, storageTarget }) => {
  const record = stateBindingRecord({ site: id, storageTarget, createdAt: '2026-01-05T09:00:00Z' });
  return writeFile(stateBindingPath(stateDir), JSON.stringify(record));
};

test('the index gives no commit but inside `write`, and a writer ends with its work', async () => {
  assert.equal('openCatalog' in catalog, false);
  await withSite(async (site) => {
    await bind(site);
    const opened = catalog.openSiteCatalog(site);
    assert.deepEqual(Object.keys(opened).sort(), ['read', 'status', 'write']);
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
