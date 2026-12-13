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
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';

const base = await mkdtemp(path.join(os.tmpdir(), 'foliwake-upload-binding-'));
after(async () => {
  closeLocalStores();
  await rm(base, { recursive: true, force: true });
});

test('a store not bound to the site is refused, and nothing is written to it', async () => {
  const endpoint = pathToFileURL(path.join(base, 'storage')).href;
  const store = { endpoint, bucket: 'foreign', region: 'us-east-1', accessKeyId: 'x', secretAccessKey: 'x' };
  await ensureBucket(openStore(store)); // the bucket exists, bound to no site
  const stateDir = path.join(base, 'state');
  const site = {
    id: 'acme',
    store,
    storageTarget: `${endpoint}/foreign`,
    stateDir,
    dbPath: path.join(stateDir, 'state.db'),
    missingCredentials: [],
    configFile: path.join(base, 'foliwake.config.json'),
  };
  const runtime = { siteSettings: async () => site };
  await assert.rejects(fileSiteOf(runtime, { id: 'acme', privateValues: {} }), { code: 'SITE_NOT_ADOPTED' });
  assert.equal((await openStore(store).get('site.json')).status, 'missing');
});
