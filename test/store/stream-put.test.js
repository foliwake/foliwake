// The streaming put contract (file-layer §6.2) on every built-in store: memory, filesystem, a local bucket
// (src/store/open.ts), a prefixed view and the S3 adapter over a fake endpoint. SeaweedFS: s3-stream-put.test.js.
import '../isolate-ledger.js';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createMemoryStore, createPrefixedStore } from '@foliwake/versioned-repository/store';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { fakeS3 } from './fake-s3.js';
import { defineStreamPutConformance } from './stream-put-conformance.js';

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-stream-put-')));
const opened = [];
after(() => {
  for (const store of opened) store.close();
  closeLocalStores();
  rmSync(base, { recursive: true, force: true });
});

function filesystemStore(name) {
  const store = createFilesystemStore({ root: path.join(base, name) });
  opened.push(store);
  return store;
}

describe('memory store: streaming put', () => {
  const store = createMemoryStore();
  defineStreamPutConformance(() => ({ store }));
});

describe('filesystem store: streaming put', () => {
  const store = filesystemStore('fs');
  defineStreamPutConformance(() => ({ store }));
});

describe('local bucket: streaming put', () => {
  let store;
  before(async () => {
    const endpoint = pathToFileURL(path.join(base, 'storage')).href;
    store = openStore({
      endpoint,
      bucket: 'site',
      region: 'us-east-1',
      accessKeyId: 'unused',
      secretAccessKey: 'unused',
    });
    await ensureBucket(store);
  });
  defineStreamPutConformance(() => ({ store }));
});

describe('prefixed filesystem store: streaming put', () => {
  const store = createPrefixedStore(filesystemStore('prefixed'), 'runs/one/');
  defineStreamPutConformance(() => ({ store }));
});

describe('S3 store over a fake endpoint: streaming put', () => {
  const store = createS3Store(fakeS3().options);
  defineStreamPutConformance(() => ({ store }), { ranges: false, types: false, readsBeforeExists: true });
});
