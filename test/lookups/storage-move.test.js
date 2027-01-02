// A storage move between two versions of a lookup: its objects are copied like all others, the next version is
// published in the new storage, and both are answered there. A lookup has no mutable key of its own.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';

import { closeLocalStores } from '../../dist/store/index.js';
import { localPlace, moveAll, newMove, openLedger } from '../operations/storage-move-helpers.js';
import { done, lookupSite, recipe, T } from './lookup-site.js';

const by = { requestedBy: 'test' };

async function publishRecipes(site, title) {
  await site.writeRecipes([recipe('soup', title)]);
  const preview = await site.publisher.preview(by);
  done(preview);
  const expect = { preview: preview.siteRelease };
  done(await site.publisher.publish({ ...by, pages: [], collections: ['recipes'], expect }));
}

test('versions from before and after a storage move are answered from the new storage', T, async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-lookup-move-')));
  const { place: from } = await localPlace(dir, 'old');
  const { place: to } = await localPlace(dir, 'new');
  const site = await lookupSite({ store: from.store });
  const ledger = openLedger(path.join(dir, 'state', 'publisher.sqlite'));
  let server = null;
  try {
    await publishRecipes(site, 'Before');
    const before = await site.entry('live');
    const move = await newMove(ledger.ledger);
    await moveAll(ledger.ledger, move.id, from, to);
    await site.reopen({ store: to.store });
    await publishRecipes(site, 'After');
    assert.deepEqual(await site.entry('live'), before, 'the old storage is not written any more');

    server = await startOrigin({ port: 0, log() {}, store: to.store });
    const base = `http://127.0.0.1:${server.address().port}/data/recipes`;
    const json = async (address) => (await fetch(address)).json();
    const { version } = await json(`${base}.json`);
    assert.notEqual(version, before.version);
    const titleOf = async (id) => (await json(`${base}/${id}/en/home/soup.json`)).fields.title;
    assert.deepEqual([await titleOf(before.version), await titleOf(version)], ['Before', 'After']);
  } finally {
    server?.closeAllConnections();
    server?.close();
    ledger.close();
    await site.close();
    closeLocalStores();
    await rm(dir, { recursive: true, force: true });
  }
});
