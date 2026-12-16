// The upload routes use a site's store only when it is bound to the site (src/http/files-site.ts; intent `use`, as
// every write of a site checks): a site whose storage names a bucket nobody bound is refused before any write.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { fileSiteOf } from '../../dist/http/files-site.js';
import { writeStateBinding, writeStoreBinding } from '../../dist/sites/binding.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';

const base = await mkdtemp(path.join(os.tmpdir(), 'foliwake-upload-binding-'));
after(async () => {
  closeLocalStores();
  await rm(base, { recursive: true, force: true });
});

/** A site with its own bucket in a local folder, made and bound to nobody. */
async function siteWith(bucket) {
  const endpoint = pathToFileURL(path.join(base, 'storage')).href;
  const store = { endpoint, bucket, region: 'us-east-1', accessKeyId: 'x', secretAccessKey: 'x' };
  await ensureBucket(openStore(store));
  const stateDir = path.join(base, bucket);
  return {
    id: 'acme',
    store,
    storageTarget: `${endpoint}/${bucket}`,
    stateDir,
    dbPath: path.join(stateDir, 'state.db'),
    missingCredentials: [],
    configFile: path.join(base, 'foliwake.config.json'),
  };
}

test('a store not bound to the site is refused, and nothing is written to it', async () => {
  const site = await siteWith('foreign');
  const runtime = { siteSettings: async () => site };
  await assert.rejects(fileSiteOf(runtime, { id: 'acme', privateValues: {} }), { code: 'SITE_NOT_ADOPTED' });
  assert.equal((await openStore(site.store).get('site.json')).status, 'missing');
});

test('what changed at the site during a request: its kinds, its limits or its storage', async () => {
  const filesOf = (files) => ({ data: resolveDataSettings({ files }) });
  const site = { ...(await siteWith('own')), ...filesOf({ allow: ['indexed'] }) };
  const record = { createdAt: '2026-12-15T00:00:00.000Z', adopted: false };
  await writeStoreBinding(openStore(site.store), site, record);
  await writeStateBinding(site, record);
  let now = site;
  const { changed } = await fileSiteOf({ siteSettings: async () => now }, { id: 'acme' });
  now = { ...site, ...filesOf({ allow: ['indexed'] }) };
  assert.equal(await changed(), null, 'the same settings, read again');
  now = { ...site, ...filesOf({}) };
  assert.equal(await changed(), 'files', 'the kind is not allowed any more');
  now = { ...site, ...filesOf({ allow: ['indexed'], limits: { indexed: { maxBytes: 1000 } } }) };
  assert.equal(await changed(), 'files', 'its limit is lower');
  now = { ...site, data: undefined };
  assert.equal(await changed(), 'files', 'the site takes no files');
  now = { ...site, storageTarget: 'elsewhere' };
  assert.equal(await changed(), 'storage');
});
