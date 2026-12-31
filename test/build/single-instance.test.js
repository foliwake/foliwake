// R3 P1 (plan D2): the old module paths are pure re-exports of the storage package, so a process has
// exactly one StoreError class (instanceof checks across the engine) and one capability cache.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as viaPackageCanonical from '@foliwake/versioned-repository/canonical';
import * as viaPackage from '@foliwake/versioned-repository/store';
import * as viaPackageS3 from '@foliwake/versioned-repository/store/s3';
import * as viaPackageLegacy from '@foliwake/versioned-repository/foliwake-records';

import * as viaCanonical from '../../dist/shared/canonical.js';
import * as viaCache from '../../dist/store/capability-cache.js';
import * as viaErrors from '../../dist/store/errors.js';
import * as viaImmutable from '../../dist/store/immutable.js';
import * as viaIndex from '../../dist/store/index.js';
import * as viaMemory from '../../dist/store/memory.js';
import * as viaRecords from '../../dist/publish/records.js';
import * as viaMetrics from '../../dist/store/metrics.js';
import * as viaS3 from '../../dist/store/s3.js';

test('StoreError and the moved functions are the package\'s own (same identity through every path)', () => {
  assert.equal(viaErrors.StoreError, viaPackage.StoreError);
  assert.equal(viaIndex.StoreError, viaPackage.StoreError);
  assert.ok(new viaErrors.StoreError('integrity', 'x') instanceof viaPackage.StoreError);
  assert.equal(viaImmutable.putImmutable, viaPackage.putImmutable);
  assert.equal(viaMemory.createMemoryStore, viaPackage.createMemoryStore);
  assert.equal(viaCache.ensureStoreCapabilities, viaPackage.ensureStoreCapabilities);
  assert.equal(viaCanonical.digestBytes, viaPackageCanonical.digestBytes);
  assert.equal(viaCanonical.canonicalJson, viaPackageCanonical.canonicalJson);
  // R3 P2: the S3 adapter and the metrics collector.
  assert.equal(viaS3.createS3Store, viaPackageS3.createS3Store);
  assert.equal(viaIndex.createS3Store, viaPackageS3.createS3Store);
  assert.equal(viaS3.ensureBucket, viaPackageS3.ensureBucket);
  // store/index's ensureBucket also covers local folders (src/store/open.ts); for S3 stores it is the package's.
  assert.notEqual(viaIndex.ensureBucket, viaPackageS3.ensureBucket);
  assert.equal(viaS3.deleteProbeObject, viaPackageS3.deleteProbeObject);
  assert.equal(viaS3.PROBE_PREFIX, viaPackageS3.PROBE_PREFIX);
  assert.equal(viaMetrics.createStoreMetrics, viaPackage.createStoreMetrics);
  assert.equal(viaMetrics.recordPhysical, viaPackage.recordPhysical);
  // R3 P3: the existing record format.
  assert.equal(viaRecords.createRecordReader, viaPackageLegacy.createRecordReader);
  assert.equal(viaRecords.createOperationRecords, viaPackageLegacy.createOperationRecords);
  assert.equal(viaRecords.trustRecord, viaPackageLegacy.trustRecord);
  assert.equal(viaRecords.liveRefRecord, viaPackageLegacy.liveRefRecord);
  assert.equal(viaRecords.canonicalBytes, viaPackageCanonical.canonicalBytes);
  assert.equal(viaRecords.LIVE_KEY, 'refs/live.json');
});

// The additions: the raw reader, the write helpers, the ref write, the mutable-key rules, and the memory and the shared
// reads of records.
test('every name the old records module exported is exported by the package, and only known names besides', () => {
  const old = Object.keys(viaRecords).sort();
  assert.deepEqual(old.filter((name) => !(name in viaPackageLegacy)), [], 'nothing the engine imported is lost');
  const added = Object.keys(viaPackageLegacy).filter((name) => !old.includes(name)).sort();
  assert.deepEqual(added, [
    'BoundedMap',
    'HEAP_BYTES_PER_RECORD_BYTE',
    'NAMED_VERSIONS_KEY',
    'RECORD_CACHE_BYTES',
    'RefWriteIntegrityError',
    'createRawReader',
    'createRecordCache',
    'isMutableKey',
    'memoryOfRecord',
    'memoryOfValue',
    'prepareRefWrite',
    'putCodeRelease',
    'putContentRelease',
    'putEntryObject',
    'putRecordAt',
    'putSiteRelease',
    'restoreRefWrite',
    'shareRead',
    'writeRefOnce',
  ]);
});

test('the record reader throws the package\'s StoreError for a missing record', async () => {
  const read = viaRecords.createRecordReader(viaPackage.createMemoryStore());
  await assert.rejects(read('records/missing.json'), (error) => error instanceof viaErrors.StoreError && error instanceof viaPackage.StoreError && error.kind === 'integrity');
});

test('the S3 adapter throws the package\'s StoreError', async () => {
  const store = viaS3.createS3Store({
    endpoint: 'http://127.0.0.1:9',
    bucket: 'single-instance',
    accessKeyId: 'test',
    secretAccessKey: 'test',
    fetch: async () => new Response('', { status: 403 }),
  });
  await assert.rejects(store.get('k'), (error) => error instanceof viaErrors.StoreError && error instanceof viaPackage.StoreError);
});

test('one capability cache: a result cached through one path is a hit through the other', async () => {
  viaIndex.clearCapabilityCache();
  const store = viaPackage.createMemoryStore();
  viaPackage.setStoreIdentity(store, 'single-instance-test'); // only identified stores are cached
  let probes = 0;
  const probe = async (s) => {
    probes += 1;
    return viaPackage.checkStoreCapabilities(s);
  };
  const first = await viaPackage.ensureStoreCapabilities(store, { probe });
  assert.equal(first.ok, true);
  await viaCache.ensureStoreCapabilities(store, { probe });
  assert.equal(probes, 1, 'the second call through the old path hits the cache the package path filled');
  viaIndex.clearCapabilityCache();
});
