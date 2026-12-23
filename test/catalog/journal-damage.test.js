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
import { StoreError } from '@foliwake/versioned-repository/store';
import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { EPOCH_KEY, entryKey, headKey } from '../../dist/catalog/index.js';
import {
  addPicture,
  catalogOf,
  createPicture,
  freshScope,
  recordAt,
  request,
  setHead,
  setHeadBytes,
} from './journal-helpers.js';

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
  assert.match((await catalog.read()).failure, /is missing/, 'the failure stays until the catalog is opened again');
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

/** A catalog over `store` whose trust interval runs on a clock the test moves. */
function trustingCatalog(store, scope, options = {}) {
  const clock = { ms: 0 };
  const catalog = catalogOf(store, scope, { verifyAfterMs: 60_000, elapsed: () => clock.ms, ...options });
  return { catalog, clock };
}

test('a writer past its trust interval finds an entry removed from the middle of the history', T, async () => {
  const { root, store, scope, item, epoch } = await journal();
  const { catalog, clock } = trustingCatalog(store, scope);
  await catalog.read();
  remove(root, entryKey(epoch, 2));
  clock.ms += 59_000;
  assert.equal((await catalog.read()).failure, null, 'inside the interval the kept prefix is trusted');
  clock.ms += 2_000;
  assert.match((await catalog.read()).failure, /is missing/, 'a read past the interval checks every entry');
  await assert.rejects(catalog.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
});

for (const head of ['absent', 'stale']) {
  test(`a gap found once is never filled by a retry (head ${head})`, T, async () => {
    const { root, store, scope, item, epoch } = await journal();
    const { catalog, clock } = trustingCatalog(store, scope);
    await catalog.read();
    remove(root, entryKey(epoch, 2));
    remove(root, headKey(epoch));
    if (head === 'stale') await setHead(store, epoch, 1);
    clock.ms += 61_000;
    const same = request([addPicture(item, 3, 4)]);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(catalog.commit(same), codeOf('CATALOG_INTEGRITY'));
    }
    assert.equal((await store.get(entryKey(epoch, 2))).status, 'missing', 'the missing entry stays missing');
    assert.match((await catalog.read()).failure, /000000000002\.json is missing/);
  });
}

test('a writer that loses a race checks its trust interval again before the next attempt', T, async () => {
  const { root, store, scope, item, epoch } = await journal();
  const clock = { ms: 0 };
  let raced = false;
  /** Before the writer's first write: a rival takes that sequence, entry 2 goes, and the interval runs out. */
  const racing = {
    get: (key) => store.get(key),
    putIfMatch: (...args) => store.putIfMatch(...args),
    putCreateOnly: async (key, bytes, type) => {
      if (!raced && key === entryKey(epoch, 5)) {
        raced = true;
        await catalogOf(store, scope).commit(request([createPicture(scope, 'rival/one')]));
        remove(root, entryKey(epoch, 2));
        clock.ms += 61_000;
      }
      return store.putCreateOnly(key, bytes, type);
    },
  };
  const writer = catalogOf(racing, scope, { verifyAfterMs: 60_000, elapsed: () => clock.ms });
  await writer.read();
  await assert.rejects(writer.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
  assert.ok(raced);
  assert.equal((await store.get(entryKey(epoch, 6))).status, 'missing', 'the losing writer wrote nothing after');
});

test('epoch.json that disappears after a reader read it is a failure, never a new journal', T, async () => {
  const { root, store, catalog, item } = await journal();
  remove(root, EPOCH_KEY);
  const read = await catalog.read();
  assert.match(read.failure, /epoch\.json is missing, but this reader read the journal, up to entry 4/);
  await assert.rejects(catalog.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
  assert.equal((await store.get(EPOCH_KEY)).status, 'missing', 'no new journal was started');
});

test('an interval of zero checks every entry even when the clock it is given goes back', T, async () => {
  const { root, store, scope, item, epoch } = await journal();
  let ms = 1_000_000;
  const catalog = catalogOf(store, scope, { verifyAfterMs: 0, elapsed: () => (ms -= 1_000) });
  await catalog.read();
  remove(root, entryKey(epoch, 2));
  await assert.rejects(catalog.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
});

test('an interval that is not a finite number of milliseconds is refused', T, () => {
  for (const verifyAfterMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => catalogOf(null, freshScope(), { verifyAfterMs }), codeOf('CATALOG_OPTIONS_INVALID'));
  }
});

test('a reader that found damage stays stopped, at the last good entry, until it is opened again', T, async () => {
  const { root, store, scope, epoch } = await journal();
  const { catalog, clock } = trustingCatalog(store, scope);
  await catalog.read();
  remove(root, entryKey(epoch, 2));
  clock.ms += 61_000;
  const first = await catalog.read();
  assert.match(first.failure, /000000000002\.json is missing/);
  assert.equal(first.state.seq, 1, 'the state after the entry before the damaged one');
  const second = await catalog.read();
  assert.deepEqual([second.failure, second.state.seq], [first.failure, 1], 'the same view, no new reading');
});

test(
  'a failure is not cleared by a repair the same reader sees; a reopened catalog reads the repaired journal',
  T,
  async () => {
    const { store, scope, item, epoch } = await journal();
    const catalog = catalogOf(store, scope);
    await setHeadBytes(store, epoch, '{');
    assert.match((await catalog.read()).failure, /does not parse/);
    await setHead(store, epoch, 4);
    assert.match((await catalog.read()).failure, /does not parse/);
    await assert.rejects(catalog.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
    const reopened = catalogOf(store, scope);
    assert.deepEqual(await reopened.commit(request([addPicture(item, 3, 4)])), { result: 'applied', seq: 5 });
  },
);

test(
  'entries authenticated in a replay that failed on its head are remembered: their gap is never filled',
  T,
  async () => {
    const { root, store, scope, epoch } = await journal();
    await setHeadBytes(store, epoch, '{');
    const catalog = catalogOf(store, scope);
    const read = await catalog.read();
    assert.deepEqual([read.state.seq, /does not parse/.test(read.failure)], [4, true]);
    remove(root, headKey(epoch));
    remove(root, entryKey(epoch, 2));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(
        catalog.commit(request([createPicture(scope, `new/p${attempt}`)])),
        codeOf('CATALOG_INTEGRITY'),
      );
    }
    assert.equal((await store.get(entryKey(epoch, 2))).status, 'missing');
  },
);

for (const [what, damage] of [
  ['a head that does not parse', ({ store, epoch }) => setHeadBytes(store, epoch, '{')],
  ['an opening that cannot be read', ({ root, epoch }) => garble(root, entryKey(epoch, 1))],
]) {
  test(`epoch.json that vanishes after a replay that failed on ${what} is never replaced`, T, async () => {
    const journalOnRoot = await journal();
    const { root, store, scope } = journalOnRoot;
    await damage(journalOnRoot);
    const catalog = catalogOf(store, scope);
    assert.notEqual((await catalog.read()).failure, null);
    remove(root, EPOCH_KEY);
    await assert.rejects(catalog.commit(request([createPicture(scope, 'new/one')])), codeOf('CATALOG_INTEGRITY'));
    assert.equal((await store.get(EPOCH_KEY)).status, 'missing', 'no new journal was started');
  });
}

test('a write sent again after an unknown outcome goes through the trust interval first', T, async () => {
  const { root, store, scope, item, epoch } = await journal();
  const clock = { ms: 0 };
  let lost = false;
  /** The first write of entry 5 loses its reply before it lands; meanwhile entry 2 goes and the interval runs out. */
  const lossy = {
    get: (key) => store.get(key),
    putIfMatch: (...args) => store.putIfMatch(...args),
    putCreateOnly: async (key, bytes, type) => {
      if (lost || key !== entryKey(epoch, 5)) return store.putCreateOnly(key, bytes, type);
      lost = true;
      remove(root, entryKey(epoch, 2));
      clock.ms += 61_000;
      throw new StoreError('ambiguous', 'test: the reply was lost before the write landed');
    },
  };
  const writer = catalogOf(lossy, scope, { verifyAfterMs: 60_000, elapsed: () => clock.ms });
  await writer.read();
  await assert.rejects(writer.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
  assert.ok(lost);
  assert.equal((await store.get(entryKey(epoch, 5))).status, 'missing', 'the entry was not sent again');
});
