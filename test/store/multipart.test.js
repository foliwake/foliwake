// Multipart writes (file-layer §6.2, slice 4c) on the memory store and a prefixed view of it. The filesystem store
// and local buckets have none (uploads spool there). SeaweedFS: s3-multipart.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createMemoryStore, createPrefixedStore, hasMultipart } from '@foliwake/versioned-repository/store';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { defineMultipartConformance } from './multipart-conformance.js';

describe('memory store: multipart', () => {
  const store = createMemoryStore();
  defineMultipartConformance(() => ({ store }));
  test('every upload ends completed or aborted', () => assert.equal(store.openUploads(), 0));
});

describe('prefixed memory store: multipart', () => {
  const backing = createMemoryStore();
  const store = createPrefixedStore(backing, 'runs/one/');
  defineMultipartConformance(() => ({ store }));
  test('keys are under the prefix', () => assert.ok(backing.keys().every((key) => key.startsWith('runs/one/'))));
  test('an upload of another prefix is not aborted through this one', async () => {
    const other = createPrefixedStore(backing, 'runs/two/');
    const { uploadId } = await other.createMultipart('media/x.mp3');
    await assert.rejects(store.abortMultipart('media/x.mp3', uploadId));
    await other.abortMultipart('media/x.mp3', uploadId);
    assert.equal(backing.openUploads(), 0);
  });
});

test('the filesystem store has no multipart members, and a prefixed view of it neither', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-multipart-'));
  const store = createFilesystemStore({ root });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(hasMultipart(store), false);
  assert.equal(hasMultipart(createPrefixedStore(store, 'a/')), false);
  assert.equal(hasMultipart(createMemoryStore()), true);
});
