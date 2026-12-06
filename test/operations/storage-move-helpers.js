// Shared parts of the storage move copy and check tests: places (a local bucket folder or a SeaweedFS bucket),
// a ledger on a real state database file, a move row, a site-like set of objects, and stores that count their
// requests or fail on purpose.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { StoreError, ensureBucket, openStore } from '../../dist/store/index.js';
import { openDatabase } from '../../dist/publish/db.js';
import { sqliteMoveLedger } from '../../dist/operations/storage-move/move-ledger.js';
import { checkObjectLimits, listSource, listTargetOnce } from '../../dist/operations/storage-move/listing.js';
import { copyPass } from '../../dist/operations/storage-move/copy.js';
import { verifyPass } from '../../dist/operations/storage-move/verify.js';
import { createTestBucket } from '../store/helpers.js';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const bodyOf = (key) => Buffer.from(`bytes of ${key}`);

/** More than one listing page of write-once objects, two refs, and keys a move never copies. */
export const BLOB_KEYS = Array.from({ length: 1205 }, (_, i) => `blobs/${String(i).padStart(5, '0')}`);
export const MUTABLE_KEYS = ['refs/live.json', 'branches/draft/ref.json'];
export const SKIPPED_KEYS = ['_probe/abc/one.json', 'site.json'];
export const SITE_KEYS = [...BLOB_KEYS, ...MUTABLE_KEYS, ...SKIPPED_KEYS];
export const MOVED_KEYS = [...BLOB_KEYS, ...MUTABLE_KEYS];

/** A bucket folder under `dir` (made empty), as a place of a move. */
export async function localPlace(dir, bucket) {
  const config = {
    endpoint: pathToFileURL(path.join(dir, 'storage')).href,
    bucket,
    region: 'us-east-1',
    accessKeyId: '',
    secretAccessKey: '',
  };
  await ensureBucket(openStore(config), { create: true });
  return { config, place: placeOf(config), cleanup: async () => {} };
}

/** A fresh SeaweedFS test bucket, as a place of a move. */
export async function s3Place(env) {
  const bucket = await createTestBucket(env);
  return { config: bucket.config, place: placeOf(bucket.config), cleanup: bucket.cleanup };
}

export const placeOf = (config) => ({ store: openStore(config), admin: bucketAdmin(config) });

export async function fill(store, keys, body = bodyOf) {
  for (let i = 0; i < keys.length; i += 25) {
    await Promise.all(keys.slice(i, i + 25).map((key) => store.putCreateOnly(key, body(key), 'text/plain')));
  }
}

/** A ledger on a state database file (a second call on the same file is a restarted process). */
export function openLedger(file) {
  const db = openDatabase(file);
  return { ledger: sqliteMoveLedger(db.raw), close: () => db.close() };
}

let moveNo = 0;

export async function newMove(ledger, { site = 'demo', ontoPrevious = false } = {}) {
  moveNo += 1;
  const id = `sm_${String(moveNo).padStart(32, '0')}`;
  const from = { kind: 'local', endpoint: 'file:///data/storage', bucket: 'from-bucket', region: 'us-east-1' };
  const to = { kind: 's3', endpoint: 'http://127.0.0.1:8333', bucket: 'to-bucket', region: 'us-east-1' };
  const names = { accessKeyEnv: 'TO_KEY_ID', secretKeyEnv: 'TO_SECRET' };
  return ledger.createMove({
    id,
    site,
    from,
    to: { ...to, ...names },
    fromTarget: 'file:///data/storage/from-bucket',
    toTarget: 'http://127.0.0.1:8333/to-bucket',
    ontoPrevious,
    requestedBy: 'owner@example.test',
  });
}

/** List, learn the target, check limits, copy (refs too unless `mutable: 'skip'`), check. */
export async function moveAll(ledger, moveId, from, to, options = {}) {
  const delta = await listSource(ledger, moveId, from.admin);
  await listTargetOnce(ledger, moveId, to.admin);
  await checkObjectLimits(ledger, moveId, to.admin);
  const copy = await copyPass(ledger, moveId, from, to, { mutable: 'copy', retryDelayMs: 1, ...options });
  const verify = await verifyPass(ledger, moveId, from, to, { retryDelayMs: 1, ...options });
  return { delta, copy, verify };
}

/** Every moved key is in the target with the source's bytes; skipped keys are not. */
export async function assertSameObjects(from, to, keys = MOVED_KEYS) {
  for (const key of keys) {
    const [a, b] = await Promise.all([from.store.get(key), to.store.get(key)]);
    assert.equal(b.status, 'ok', `${key} is in the target`);
    assert.equal(sha256(b.body), sha256(a.body), `${key} has the same bytes`);
  }
  for (const key of SKIPPED_KEYS) assert.equal(await to.admin.exists(key), false, `${key} is not copied`);
}

/** A store that counts its reads and writes. */
export function counting(store) {
  const counts = { get: 0, put: 0, readsByKey: {} };
  async function get(key) {
    counts.get += 1;
    counts.readsByKey[key] = (counts.readsByKey[key] ?? 0) + 1;
    return store.get(key);
  }
  async function putCreateOnly(...args) {
    counts.put += 1;
    return store.putCreateOnly(...args);
  }
  async function putIfMatch(...args) {
    counts.put += 1;
    return store.putIfMatch(...args);
  }
  return { store: { kind: store.kind, get, putCreateOnly, putIfMatch }, counts };
}

/** The process "dies" after `n` calls of `method`: every later call throws (not a passing store failure). */
export function dyingAfter(store, method, n) {
  let calls = 0;
  async function dyingCall(...args) {
    calls += 1;
    if (calls > n) throw new Error('simulated crash');
    return store[method](...args);
  }
  return { ...counting(store).store, [method]: dyingCall };
}

/** A store whose first `n` reads fail as unavailable. */
export function flakyReads(store, n) {
  let left = n;
  const get = async (key) => {
    if (left-- > 0) throw new StoreError('unavailable', 'simulated outage');
    return store.get(key);
  };
  return { ...counting(store).store, get };
}

/**
 * Bodies a pass really holds: every body a store returns counts from its read until the pass marks the object
 * done in the ledger (or reads the same key from the same store again, which drops the earlier body). `peak` is
 * the most bytes held at one time. Wrap both stores and the ledger.
 */
export function allocationMeter() {
  const live = new Map();
  const meter = { held: 0, peak: 0 };
  function hold(id, bytes) {
    meter.held += bytes - (live.get(id) ?? 0);
    live.set(id, bytes);
    meter.peak = Math.max(meter.peak, meter.held);
  }
  function releaseKey(key) {
    for (const side of ['from', 'to']) {
      meter.held -= live.get(`${side}:${key}`) ?? 0;
      live.delete(`${side}:${key}`);
    }
  }
  function store(side, inner) {
    async function get(key) {
      const got = await inner.get(key);
      if (got.status === 'ok') hold(`${side}:${key}`, got.body.length);
      return got;
    }
    return { ...counting(inner).store, get, putCreateOnly: inner.putCreateOnly, putIfMatch: inner.putIfMatch };
  }
  function ledger(inner) {
    async function markCopied(id, key, facts) {
      await inner.markCopied(id, key, facts);
      releaseKey(key);
    }
    async function markVerified(id, key) {
      await inner.markVerified(id, key);
      releaseKey(key);
    }
    return { ...inner, markCopied, markVerified };
  }
  return { meter, store, ledger };
}
