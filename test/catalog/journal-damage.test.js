// A damaged catalog journal on the filesystem store, where a test can change stored rows directly: bytes that no
// longer match the checksum the store keeps (the store's own integrity failure), and entries removed or replaced
// with a checksum that matches. A cold reader reports the failure with the last good state; a warm writer, whose
// cache was built before the damage, refuses to commit as a cold one would once its trust interval is over (here
// zero), and a writer within its interval still checks the entry its cache ends at.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { canonicalBytes } from '@foliwake/versioned-repository/canonical';
import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { EPOCH_KEY, entryKey, headKey } from '../../dist/catalog/index.js';
import { addPicture, catalogOf, createPicture, freshScope, recordAt, request } from './journal-helpers.js';

const T = { timeout: 60_000 };
const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-catalog-damage-'));
const open = [];
let n = 0;
after(() => {
  for (const store of open) store.close();
  rmSync(base, { recursive: true, force: true });
});

/** A journal of four entries on a fresh root: the opening, a picture and two versions. */
async function journal() {
  const root = path.join(base, `root-${++n}`);
  const store = createFilesystemStore({ root });
  open.push(store);
  const scope = freshScope();
  // Checks every entry again before each commit: the damage below is found by the next commit.
  const catalog = catalogOf(store, scope, { verifyAfterMs: 0 });
  const create = createPicture(scope, 'signals/arm-left');
  await catalog.commit(request([create]));
  await catalog.commit(request([addPicture(create.item, 1)]));
  await catalog.commit(request([addPicture(create.item, 2, 3)]));
  const { epoch } = await recordAt(store, EPOCH_KEY);
  return { root, store, scope, catalog, item: create.item, epoch };
}

/** Runs one statement on the store's database from outside the store. */
function sql(root, statement, ...values) {
  const db = new DatabaseSync(path.join(root, DATABASE_FILE));
  try {
    db.prepare(statement).run(...values);
  } finally {
    db.close();
  }
}

const garble = (root, key) => sql(root, "UPDATE objects SET bytes = CAST('{}' AS BLOB) WHERE key = ?", key);
const remove = (root, key) => sql(root, 'DELETE FROM objects WHERE key = ?', key);
function replaceChecked(root, key, record) {
  const bytes = canonicalBytes(record);
  const sha = createHash('sha256').update(bytes).digest('hex');
  sql(root, 'UPDATE objects SET bytes = ?, sha256 = ? WHERE key = ?', bytes, sha, key);
}

const codeOf = (code) => (error) => error?.code === code;

for (const [where, keyOf, seq] of [
  ['the last entry', (epoch) => entryKey(epoch, 4), 3],
  ['the opening', (epoch) => entryKey(epoch, 1), 0],
  ['the head', (epoch) => headKey(epoch), 4],
]) {
  test(
    `bytes the store finds damaged at ${where}: a failure with the last good state, not a rejected read`,
    T,
    async () => {
      const { root, store, scope, epoch } = await journal();
      garble(root, keyOf(epoch));
      const read = await catalogOf(store, scope).read();
      assert.match(read.failure, /damaged bytes/);
      assert.equal(read.state.seq, seq);
    },
  );
}

test('damaged bytes at the entry a warm cache ends at: the reader replays again and reports it', T, async () => {
  const { root, catalog, epoch } = await journal();
  garble(root, entryKey(epoch, 4));
  const read = await catalog.read();
  assert.match(read.failure, /damaged bytes/);
  assert.equal(read.state.seq, 3);
});

test('a warm writer refuses to commit over an entry that was removed from the history', T, async () => {
  const { root, catalog, item, epoch } = await journal();
  remove(root, entryKey(epoch, 2));
  await assert.rejects(catalog.commit(request([addPicture(item, 3, 4)])), (error) => {
    return error.code === 'CATALOG_INTEGRITY' && /is missing/.test(error.message);
  });
  // A cold reader sees the gap as the end of the epoch, and the head, which names entry 4, as ahead of it.
  assert.match((await catalog.read()).failure, /after the last/);
});

test('a warm writer refuses to commit over an entry replaced with other bytes and a matching checksum', T, async () => {
  const { root, store, catalog, item, epoch } = await journal();
  const stored = await recordAt(store, entryKey(epoch, 1));
  replaceChecked(root, entryKey(epoch, 1), { ...stored, request: { ...stored.request, by: 'acct_other' } });
  await assert.rejects(catalog.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
  assert.equal((await store.get(entryKey(epoch, 5))).status, 'missing', 'nothing was written');
});

test('a writer within its trust interval still finds a damaged last entry before it commits', T, async () => {
  const { root, store, scope, item, epoch } = await journal();
  const trusting = catalogOf(store, scope, { verifyAfterMs: 3_600_000 });
  await trusting.read();
  garble(root, entryKey(epoch, 4));
  await assert.rejects(trusting.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
});

test('a writer past its trust interval finds an entry removed from the middle of the history', T, async () => {
  const { root, store, scope, item, epoch } = await journal();
  const clock = { now: Date.now() };
  const writer = catalogOf(store, scope, { verifyAfterMs: 60_000, now: () => new Date(clock.now) });
  await writer.read();
  remove(root, entryKey(epoch, 2));
  clock.now += 61_000;
  await assert.rejects(writer.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
});
