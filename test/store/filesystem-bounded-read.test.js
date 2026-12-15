// The filesystem store's bounded read (filesystem-bounded-read.ts): an object over the ceiling is refused before
// its bytes are materialized, inline in its row or streamed as chunks. What a read did is asserted on the store's
// counters (instrumentation.ts), never on timing: the bounded statements it ran and the BLOB bytes SQLite
// returned, counted as they were selected (integrity failures included). A damaged size or chunk never brings
// more than the ceiling.
// Rows are replaced between a size read and the read, and inside the read, by another connection.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, beforeEach, describe, test } from 'node:test';

import { resetInstrumentation, setInstrumentation } from '@foliwake/versioned-repository/instrumentation';
import { createPrefixedStore, readBounded } from '@foliwake/versioned-repository/store';
import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { streamOf } from './stream-put-conformance.js';

const KiB = 1024;
const MiB = 1024 * KiB;
/** A shard-like ceiling, and a key shaped like an index piece's. */
const CEILING = 256 * KiB;
const KEY = 'eligibility/pieces/live/0123abcd';

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-fs-bounded-')));
const opened = [];
after(() => {
  for (const store of opened) store.close();
  rmSync(base, { recursive: true, force: true });
});

let n = 0;
function freshStore() {
  const root = path.join(base, `root-${++n}`);
  const store = createFilesystemStore({ root });
  opened.push(store);
  return { root, store };
}

/** A second connection to the same database, for changes the store under test does not make. */
function otherConnection(root) {
  const db = new DatabaseSync(path.join(root, DATABASE_FILE));
  opened.push({ close: () => db.close() });
  return db;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const streamed = (store, key, bytes) =>
  store.putStreamCreateOnly(key, streamOf(bytes).stream, { bytes: bytes.byteLength, sha256: sha256(bytes) });

/** The store's counters during a test; `onCount(name)` runs synchronously inside the read. */
let counters;
let onCount;
beforeEach(() => {
  counters = {};
  onCount = () => {};
  const count = (name, value = 1) => {
    counters[name] = (counters[name] ?? 0) + value;
    onCount(name);
  };
  setInstrumentation({ count, countAccess() {} });
});
afterEach(() => resetInstrumentation());

const counter = (name) => counters[`store.filesystem.bounded.${name}`] ?? 0;

/** Every BLOB byte SQLite returned to the read, counted as it was selected (before any check). */
const selectedBytes = () => counter('inline-bytes') + counter('chunk-bytes');

/** Asserts that SQLite returned no BLOB bytes to the read. */
function assertNothingMaterialized() {
  assert.equal(counter('inline-bytes'), 0, 'no inline BLOB was selected');
  assert.equal(counter('chunk-bytes'), 0, 'no chunk was selected');
}

describe('inline rows', () => {
  test('within the ceiling: the bytes, the token and the type; at the ceiling exactly too', async () => {
    const { store } = freshStore();
    const body = randomBytes(CEILING);
    const put = await store.putCreateOnly(KEY, body, 'application/json');
    const got = await readBounded(store, KEY, CEILING);
    assert.deepEqual(got, { status: 'ok', body, token: put.token, contentType: 'application/json' });
    assert.deepEqual([counter('selects'), counter('inline-bytes')], [1, CEILING]);
  });

  test('an oversize row is refused by its length in the one statement, its BLOB never selected', async () => {
    const { store } = freshStore();
    await store.putCreateOnly(KEY, randomBytes(CEILING + 1));
    assert.deepEqual(await readBounded(store, KEY, CEILING), { status: 'too_large', size: CEILING + 1 });
    assert.deepEqual([counter('selects'), counter('refused')], [1, 1]);
    assertNothingMaterialized();
  });

  test('missing, an empty object, and a ceiling of 0', async () => {
    const { store } = freshStore();
    await store.putCreateOnly('empty', Buffer.alloc(0));
    await store.putCreateOnly('one', Buffer.from('x'));
    assert.deepEqual(await readBounded(store, 'none', CEILING), { status: 'missing' });
    assert.equal((await readBounded(store, 'empty', 0)).body.byteLength, 0);
    assert.deepEqual(await readBounded(store, 'one', 0), { status: 'too_large', size: 1 });
  });

  test('a row whose bytes do not match their SHA-256 is an integrity failure, its bytes counted', async () => {
    const { root, store } = freshStore();
    await store.putCreateOnly(KEY, Buffer.from('the right bytes'));
    otherConnection(root).prepare('UPDATE objects SET bytes = ? WHERE key = ?').run(Buffer.from('other bytes'), KEY);
    await assert.rejects(readBounded(store, KEY, CEILING), { name: 'StoreError', kind: 'integrity' });
    assert.equal(counter('inline-bytes'), 'other bytes'.length, 'counted as selected, before the check');
  });

  test('a row replaced by an oversize one between its size read and the read is refused', async () => {
    const { store } = freshStore();
    const first = await store.putCreateOnly(KEY, randomBytes(1 * KiB));
    assert.equal((await store.head(KEY)).size, 1 * KiB);
    await store.putIfMatch(KEY, randomBytes(CEILING * 4), first.token);
    assert.deepEqual(await readBounded(store, KEY, CEILING), { status: 'too_large', size: CEILING * 4 });
    assertNothingMaterialized();
  });

  test('an injected failure before a get fails the bounded read too', async () => {
    const { store } = freshStore();
    store.injectFault({ op: 'get', when: 'before', kind: 'unavailable' });
    await assert.rejects(readBounded(store, KEY, CEILING), { name: 'StoreError', kind: 'unavailable' });
  });
});

describe('streamed objects (an empty row standing for chunks)', () => {
  const BODY = 5 * MiB; // more than one chunk, so the body is kept as chunks

  test('within the ceiling: every chunk, checked, and the whole', async () => {
    const { store } = freshStore();
    const body = randomBytes(BODY);
    await streamed(store, KEY, body);
    const got = await readBounded(store, KEY, BODY);
    assert.equal(got.status, 'ok');
    assert.ok(got.body.equals(body));
    assert.deepEqual([counter('inline-bytes'), counter('chunk-bytes')], [0, BODY]);
  });

  test('over the ceiling, under an index-like key: refused by its recorded size, no chunk read', async () => {
    const { store } = freshStore();
    await streamed(store, KEY, randomBytes(BODY));
    assert.deepEqual(await readBounded(store, KEY, CEILING), { status: 'too_large', size: BODY });
    assert.equal(counter('refused'), 1);
    assertNothingMaterialized();
  });

  test('a recorded size above the ceiling is refused; one below the real body is an integrity failure', async () => {
    const { root, store } = freshStore();
    await streamed(store, KEY, randomBytes(BODY));
    const db = otherConnection(root);
    db.prepare('UPDATE streamed SET size = ? WHERE key = ?').run(BODY + 1, KEY);
    assert.deepEqual(await readBounded(store, KEY, BODY), { status: 'too_large', size: BODY + 1 });
    assertNothingMaterialized();
    db.prepare('UPDATE streamed SET size = ? WHERE key = ?').run(CEILING, KEY);
    await assert.rejects(readBounded(store, KEY, CEILING), { name: 'StoreError', kind: 'integrity' });
    assert.ok(selectedBytes() <= CEILING, `${selectedBytes()} bytes selected under a ${CEILING}-byte ceiling`);
    assert.equal(counter('chunk-bytes'), 0, 'the 4 MiB first chunk was not selected for a 256 KiB body');
  });

  test('a chunk replaced by a larger one is refused by its length, never selected', async () => {
    const { root, store } = freshStore();
    const body = randomBytes(BODY);
    await streamed(store, KEY, body);
    const db = otherConnection(root);
    const { blob } = db.prepare('SELECT blob FROM streamed WHERE key = ?').get(KEY);
    db.prepare('UPDATE chunks SET bytes = ? WHERE blob = ? AND n = 1').run(randomBytes(8 * MiB), blob);
    await assert.rejects(readBounded(store, KEY, BODY), { name: 'StoreError', kind: 'integrity', message: /chunk 1/ });
    assert.equal(counter('chunk-bytes'), 4 * MiB, 'only the first, sound chunk was selected');
  });

  test('a chunk whose bytes do not match its SHA-256 is an integrity failure, its bytes counted', async () => {
    const { root, store } = freshStore();
    await streamed(store, KEY, randomBytes(BODY));
    const db = otherConnection(root);
    const { blob } = db.prepare('SELECT blob FROM streamed WHERE key = ?').get(KEY);
    db.prepare('UPDATE chunks SET bytes = ? WHERE blob = ? AND n = 0').run(randomBytes(4 * MiB), blob);
    await assert.rejects(readBounded(store, KEY, BODY), { name: 'StoreError', kind: 'integrity', message: /chunk 0/ });
    assert.equal(counter('chunk-bytes'), 4 * MiB, 'counted as selected, before the check');
  });

  test('a streamed row without its body record is an integrity failure', async () => {
    const { root, store } = freshStore();
    await streamed(store, KEY, randomBytes(BODY));
    otherConnection(root).prepare('DELETE FROM streamed WHERE key = ?').run(KEY);
    await assert.rejects(readBounded(store, KEY, CEILING), { name: 'StoreError', kind: 'integrity' });
  });

  test('a small inline row replaced by an oversize streamed object after its size was read: refused', async () => {
    const { root, store } = freshStore();
    await store.putCreateOnly(KEY, randomBytes(1 * KiB));
    assert.equal((await store.head(KEY)).size, 1 * KiB);
    otherConnection(root).prepare('DELETE FROM objects WHERE key = ?').run(KEY);
    await streamed(store, KEY, randomBytes(BODY));
    assert.deepEqual(await readBounded(store, KEY, CEILING), { status: 'too_large', size: BODY });
    assertNothingMaterialized();
  });

  test('replaced by an oversize inline row inside the read, between its first statement and the snapshot', async () => {
    const { root, store } = freshStore();
    const first = await streamed(store, KEY, randomBytes(BODY));
    const other = createFilesystemStore({ root });
    opened.push(other);
    const replacement = randomBytes(BODY + MiB);
    const replace = () => other.putIfMatch(KEY, replacement, first.token);
    onCount = (name) => name === 'store.filesystem.bounded.selects' && counter('selects') === 1 && replace();
    assert.deepEqual(await readBounded(store, KEY, BODY), { status: 'too_large', size: BODY + MiB });
    assert.equal(counter('selects'), 2, 'the row was read again inside the snapshot');
    assertNothingMaterialized();
    assert.equal((await store.head(KEY)).size, BODY + MiB, 'the replacement did land between the two');
  });
});

describe('wrappers pass the bounded read on', () => {
  test('a prefixed view of a filesystem store reads through its readBounded, never its getStream', async () => {
    const { store } = freshStore();
    await store.putCreateOnly(`runs/a/${KEY}`, randomBytes(CEILING + 1));
    const view = createPrefixedStore(store, 'runs/a/');
    view.getStream = () => assert.fail('the stream would load the whole row');
    assert.deepEqual(await readBounded(view, KEY, CEILING), { status: 'too_large', size: CEILING + 1 });
    assertNothingMaterialized();
  });
});
