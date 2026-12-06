// Shared parts of the storage move copy and check tests: places (a local bucket folder or a SeaweedFS bucket),
// a ledger on a real state database file, a move row, a site-like set of objects, and stores that count their
// requests or fail on purpose.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { StoreError, ensureBucket, openStore } from '../../dist/store/index.js';
import { openDatabase } from '../../dist/publish/db.js';
import { sqliteMoveLedger } from '../../dist/operations/storage-move/move-ledger.js';
import { checkObjectLimits, listSource, listTargetOnce } from '../../dist/operations/storage-move/listing.js';
import { copyPass } from '../../dist/operations/storage-move/copy.js';
import { verifyPass } from '../../dist/operations/storage-move/verify.js';
import { placeOf } from '../../dist/operations/storage-move/bounded-read.js';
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

/**
 * A store of a place with its two reads (`get`, and `readWithin`, the bounded read) and its two writes passed
 * through `wrap(name, call)`. `head` is left out: sizes then come from the bucket listing.
 */
function wrapped(store, wrap) {
  const through =
    (name) =>
    (...args) =>
      wrap(name, () => store[name](...args), args);
  const names = ['get', 'readWithin', 'putCreateOnly', 'putIfMatch'];
  return { kind: store.kind, ...Object.fromEntries(names.map((name) => [name, through(name)])) };
}

const isRead = (name) => name === 'get' || name === 'readWithin';

/** A store that counts its reads (either kind) and writes. */
export function counting(store) {
  const counts = { get: 0, put: 0, readsByKey: {} };
  function count(name, call, [key]) {
    if (isRead(name)) {
      counts.get += 1;
      counts.readsByKey[key] = (counts.readsByKey[key] ?? 0) + 1;
    } else {
      counts.put += 1;
    }
    return call();
  }
  return { store: wrapped(store, count), counts };
}

/**
 * The process "dies" after `n` calls of `method` ('read': either read, or a write's name): every later call
 * throws (not a passing store failure).
 */
export function dyingAfter(store, method, n) {
  let calls = 0;
  function dying(name, call) {
    const counted = method === 'read' ? isRead(name) : name === method;
    if (counted && (calls += 1) > n) throw new Error('simulated crash');
    return call();
  }
  return wrapped(store, dying);
}

/** A store whose first `n` reads fail as unavailable. */
export function flakyReads(store, n) {
  let left = n;
  function flaky(name, call) {
    if (isRead(name) && left-- > 0) throw new StoreError('unavailable', 'simulated outage');
    return call();
  }
  return wrapped(store, flaky);
}

/** A store whose object at a key is changed by `change(key)` once, right before its first read. */
export function changingBeforeRead(store, change) {
  const changed = new Set();
  async function changeFirst(name, call, [key]) {
    if (isRead(name) && !changed.has(key)) {
      changed.add(key);
      await change(key);
    }
    return call();
  }
  return wrapped(store, changeFirst);
}

/**
 * Bodies a pass really holds. A read counts from the moment it starts: a bounded read for what it may buffer
 * (its `maxBytes`), a plain read for the body it returns; when it ends, for the body it returned. A body is held
 * until the pass marks the object done in the ledger (or the same store reads the key again, which drops it).
 * `peak` is the most bytes held at one time. Wrap both stores and the ledger.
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
    async function metered(name, call, [key, maxBytes]) {
      if (!isRead(name)) return call();
      const id = `${side}:${key}`;
      if (name === 'readWithin') hold(id, maxBytes);
      const got = await call();
      hold(id, got.status === 'ok' ? got.body.length : 0);
      return got;
    }
    return wrapped(inner, metered);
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
