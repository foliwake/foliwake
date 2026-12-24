// A reset of a site's storage deletes its catalog, the one legal way a root this process read is gone
// (docs/contracts/media-catalog.md §2.4): the process that ran it forgets the catalog, and the site can found another.
// Any other loss of a root the process read stays an integrity failure.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { openCatalog } from '../../dist/catalog/journal/catalog.js';
import { sweepStorage } from '../../dist/operations/storage-reset.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { createPicture, freshScope, request } from './journal-helpers.js';

let root;
before(async () => (root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-catalog-reset-'))));
after(async () => {
  closeLocalStores();
  await rm(root, { recursive: true, force: true });
});

/** A site's folder store with one item in its catalog, read by this process. */
async function siteWithCatalog(bucket) {
  const store = { endpoint: pathToFileURL(root).href, bucket, region: '', accessKeyId: '', secretAccessKey: '' };
  await ensureBucket(openStore(store), { create: true });
  const scope = freshScope();
  const add = (name) => openCatalog({ store: openStore(store), scope }).commit(request([createPicture(scope, name)]));
  assert.equal((await add('before')).result, 'applied');
  const pathsNow = async () => {
    const { state } = await openCatalog({ store: openStore(store), scope }).read();
    return Object.values(state.items).map((item) => item.path);
  };
  return { store, add, pathsNow };
}

test('after a reset the catalog is empty, and the site can found another', async () => {
  const { store, add, pathsNow } = await siteWithCatalog('reset');
  await sweepStorage({ id: 'site', store });
  assert.deepEqual(await pathsNow(), []);
  assert.equal((await add('after')).result, 'applied');
  assert.deepEqual(await pathsNow(), ['after']);
});

test('a root that is gone without a reset is an integrity failure', async () => {
  const { store, pathsNow } = await siteWithCatalog('lost');
  const admin = bucketAdmin(store);
  for await (const page of admin.list()) await admin.remove(page.map(({ key }) => key));
  await assert.rejects(pathsNow(), { code: 'CATALOG_INTEGRITY' });
});
