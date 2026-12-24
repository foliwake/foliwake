// Reading a catalog journal from a store (docs/contracts/media-catalog.md §2.2–§2.3): the root and genesis, the chain
// walked back from the root's tip to entry 1, and a store without a root. Each case breaks one rule, and the reference
// reader and the engine's reader must both find it; a store they read gives both the same state.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import {
  ENTRIES,
  JOURNAL,
  NEXT_EPOCH,
  SCOPE,
  T,
  genesisOf,
  openingAfter,
  rechained,
  rootFor,
  vector,
} from './helpers.js';
import { IMPLEMENTATIONS, ReadFailure } from './implementations.js';
import { replay } from './reference-replay.js';
import { EPOCH_KEY, GENESIS_KEY, entryKey } from './reference-store.js';

const EPOCHS = vector('epochs.json');
const OTHER_EPOCH = 'ep_7h1k4m8q2t6v9x3z5b0d';
const FIRST = ENTRIES[0];

const storeOf = (vectors) => new Map(vectors.map(({ key, record }) => [key, record]));
const twoEpochs = () => storeOf([...JOURNAL.entries, ...EPOCHS.objects]);
const EMPTY = replay(SCOPE, []);

/** A store of `entries` (each at the key its record says, unless `keyOf` says otherwise), a root and genesis. */
function storeWith(entries, root, keyOf = (entry) => entryKey(entry.epoch, entry.seq)) {
  const store = new Map(entries.map((entry) => [keyOf(entry), entry]));
  store.set(EPOCH_KEY, root);
  store.set(GENESIS_KEY, genesisOf(entries[0]));
  return store;
}

/** The golden journal of one epoch, with a root at its last entry. */
const oneEpoch = () => storeWith(ENTRIES, rootFor(FIRST, ENTRIES.at(-1)));

for (const { name, read } of IMPLEMENTATIONS) {
  const fails = (kind) => async (store, problem) =>
    assert.rejects(read(store, SCOPE), (error) => {
      assert.ok(error instanceof ReadFailure, `${name}: ${error}`);
      assert.equal(error.kind, kind, `${name}: ${error.message}`);
      assert.match(error.message, problem, name);
      return true;
    });
  const unreadable = fails('integrity');
  const unsupported = fails('unsupported');
  const reads = async (store, entries) =>
    assert.equal(digestRecord(await read(store, SCOPE)), digestRecord(replay(SCOPE, entries)), name);

  describe(`store rules: ${name} reader`, () => {
    test('a store with two epochs gives the listed state; keys off the chain are never read', T, async () => {
      const store = twoEpochs();
      assert.equal(digestRecord(await read(store, SCOPE)), EPOCHS.state.digest);
      for (const key of EPOCHS.off_chain) store.set(key, { not: 'an entry' });
      store.set(`catalog/v1/journal/${NEXT_EPOCH}/head.json`, { anything: true });
      assert.equal(digestRecord(await read(store, SCOPE)), EPOCHS.state.digest, 'whatever they hold');
    });

    test('an empty store and a bootstrap stopped before its root read as the empty state', T, async () => {
      assert.deepEqual(await read(new Map(), SCOPE), EMPTY);
      const incomplete = new Map([
        [GENESIS_KEY, genesisOf(FIRST)],
        [entryKey(FIRST.epoch, 1), FIRST],
      ]);
      assert.deepEqual(await read(incomplete, SCOPE), EMPTY);
    });

    test('without a root: entry 2 beside genesis, or a genesis that names no valid opening, is damage', T, async () => {
      const resumed = new Map([
        [GENESIS_KEY, genesisOf(FIRST)],
        [entryKey(FIRST.epoch, 1), FIRST],
        [entryKey(FIRST.epoch, 2), ENTRIES[1]],
      ]);
      await unreadable(resumed, /exists, but catalog\/v1\/epoch\.json is missing/);
      const noOpening = new Map([[GENESIS_KEY, genesisOf(FIRST)]]);
      await unreadable(noOpening, /is missing/);
      const notOpening = new Map([
        [GENESIS_KEY, genesisOf(ENTRIES[1])],
        [entryKey(FIRST.epoch, 1), ENTRIES[1]],
      ]);
      await unreadable(notOpening, /stored under another key|must open an epoch/);
      const damaged = new Map([[GENESIS_KEY, { ...genesisOf(FIRST), note: 1 }]]);
      await unreadable(damaged, /catalog-genesis\/1|not genesis/);
    });

    test('a root needs genesis, and genesis must name entry 1 of the chain', T, async () => {
      const store = twoEpochs();
      store.delete(GENESIS_KEY);
      await unreadable(store, /genesis\.json is missing beside a root/);
      store.set(GENESIS_KEY, { ...genesisOf(FIRST), opening: digestRecord(ENTRIES[1]) });
      await unreadable(store, /does not name entry 1 of the chain/);
      store.set(GENESIS_KEY, { ...genesisOf(FIRST), scope: { org: 'default', site: 'other' } });
      await unreadable(store, /another scope/);
    });

    test('the root must name its opening, by digest and previous epoch, and its tip', T, async () => {
      const store = twoEpochs();
      const root = store.get(EPOCH_KEY);
      store.set(EPOCH_KEY, { ...root, opening: { ...root.opening, entry: digestRecord(ENTRIES.at(-1)) } });
      await unreadable(store, /not the opening the root names|not the entry the chain names/);
      store.set(EPOCH_KEY, { ...root, previous: OTHER_EPOCH });
      await unreadable(store, /previous is not the (opening's|root's)/);
      store.set(EPOCH_KEY, { ...root, tip: { ...root.tip, entry: digestRecord(FIRST) } });
      await unreadable(store, /not the entry the chain names/);
    });

    test('an epoch the root does not name is never read', T, async () => {
      const store = oneEpoch();
      const unactivated = EPOCHS.objects.filter(({ key }) => key.includes(`/${NEXT_EPOCH}/`));
      for (const { key, record } of unactivated) store.set(key, record);
      await reads(store, ENTRIES);
    });

    test('a gap in an earlier epoch stops the reader', T, async () => {
      const store = twoEpochs();
      store.delete(entryKey(FIRST.epoch, 4));
      await unreadable(store, /is missing/);
    });

    test(
      'an entry of the chain stored under a key of another epoch or sequence is an integrity failure',
      T,
      async () => {
        const misplaced = rechained(4, (entry) => ({ ...entry, epoch: OTHER_EPOCH }));
        const { opening, activation } = openingAfter(misplaced);
        const underFirstEpoch = (entry) => entryKey(entry === opening ? NEXT_EPOCH : FIRST.epoch, entry.seq);
        await unreadable(storeWith([...misplaced, opening], activation, underFirstEpoch), /stored under another key/);
      },
    );

    test('a chain that opens an epoch it already closed (A, B, A) is refused', T, async () => {
      const toB = openingAfter(ENTRIES);
      const backToA = openingAfter([...ENTRIES, toB.opening], { epoch: FIRST.epoch, at: '2026-01-07T10:00:00Z' });
      const store = storeWith([...ENTRIES, toB.opening, backToA.opening], backToA.activation);
      await unreadable(store, /opens twice in one chain|opens the epoch it is in/);
    });

    test('an opening after entry 1 that names no epoch before it is an integrity failure', T, async () => {
      for (const previous of [null, { toString: 0 }, 'ep_bad']) {
        const middle = openingAfter(ENTRIES).opening;
        middle.changes[0].previous = previous;
        middle.request.payload = digestRecord(middle.changes);
        const last = openingAfter([...ENTRIES, middle], { epoch: OTHER_EPOCH, at: '2026-01-07T10:00:00Z' });
        const store = storeWith([...ENTRIES, middle, last.opening], last.activation);
        await unreadable(
          store,
          /epoch\.open names no epoch before it|only entry 1 opens the first epoch|epoch\.open: bad previous epoch/,
        );
      }
    });

    test('root formats: v1 and future versions are unsupported, other schemas damage', T, async () => {
      const root = twoEpochs().get(EPOCH_KEY);
      const future = [
        'catalog-epoch/3',
        'catalog-epoch/12',
        'catalog-epoch/1000000000',
        `catalog-epoch/${'9'.repeat(40)}`,
      ];
      for (const schema of ['catalog-epoch/1', ...future]) {
        const store = twoEpochs();
        store.set(EPOCH_KEY, { ...root, schema });
        await unsupported(store, /catalog-epoch/);
      }
      for (const record of [{ ...root, schema: 'catalog-root/2' }, { ...root, schema: 7 }, [root], 'root']) {
        const store = twoEpochs();
        store.set(EPOCH_KEY, record);
        await unreadable(store, /schema/);
      }
    });

    test('root states: another state with administrative data is unsupported, without it damage', T, async () => {
      const root = twoEpochs().get(EPOCH_KEY);
      for (const state of ['stopped', 'closing', 'moved', 'prepared', 'future']) {
        const store = twoEpochs();
        store.set(EPOCH_KEY, { ...root, state, admin: {} });
        await unsupported(store, /state/);
        store.set(EPOCH_KEY, { ...root, state, admin: null });
        await unreadable(store, /without administrative data/);
      }
      const store = twoEpochs();
      store.set(EPOCH_KEY, { ...root, admin: {} });
      await unreadable(store, /active root has administrative data/);
    });

    test('root grammar: fields, types, scope and the order of opening and tip', T, async () => {
      const root = twoEpochs().get(EPOCH_KEY);
      const broken = [
        [{ ...root, note: 'x' }, /other fields than those of catalog-epoch\/2/],
        [{ ...root, scope: { ...root.scope, site: 'other' } }, /another scope/],
        [{ ...root, opening: { ...root.opening, note: 'x' } }, /opening or tip is not \{seq, entry\}/],
        [{ ...root, tip: { ...root.tip, seq: 0 } }, /opening or tip is not \{seq, entry\}/],
        [{ ...root, previous: null }, /previous is null exactly at opening 1/],
        [{ ...root, tip: { ...root.tip, seq: root.opening.seq - 1 } }, /the tip is before the opening/],
        [{ ...root, generation: 0 }, /generation/],
        [{ ...root, generation: '12' }, /generation/],
        [{ ...root, state: 1 }, /state is not a text/],
        [{ ...root, admin: [] }, /admin is neither null nor an object/],
      ];
      for (const [record, problem] of broken) {
        const store = twoEpochs();
        store.set(EPOCH_KEY, record);
        await unreadable(store, problem);
      }
    });

    test('root consistency: the tip at the opening, and the generation rules', T, async () => {
      const store = twoEpochs();
      const root = store.get(EPOCH_KEY);
      store.set(EPOCH_KEY, { ...root, tip: { seq: root.opening.seq, entry: root.tip.entry } });
      await unreadable(store, /names another (entry|opening)/);
      store.set(EPOCH_KEY, { ...root, generation: 1 });
      await unreadable(store, /fewer generations than commits/);
      const first = oneEpoch();
      first.set(EPOCH_KEY, { ...first.get(EPOCH_KEY), generation: 1 });
      await unreadable(first, /fewer generations than (entries|commits)/);
      const longFirst = oneEpoch();
      longFirst.set(EPOCH_KEY, { ...longFirst.get(EPOCH_KEY), generation: ENTRIES.length - 1 });
      await unreadable(longFirst, /fewer generations than (entries|commits)/);
    });

    test('a first-epoch root at entry 1 with generation 1 is the founding root', T, async () => {
      await reads(storeWith([FIRST], rootFor(FIRST, FIRST, { generation: 1 })), [FIRST]);
    });

    test('an entry holding a value canonical JSON cannot write is an integrity failure', T, async () => {
      const store = twoEpochs();
      const key = entryKey(FIRST.epoch, 5);
      const entry = structuredClone(store.get(key));
      entry.changes[0].expect.rev = 1.5;
      store.set(key, entry);
      await unreadable(store, /canonical JSON|not the entry the chain names/);
    });
  });
}
