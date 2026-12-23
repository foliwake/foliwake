// Reading a catalog journal from a store (docs/contracts/media-catalog.md §2.2): epochs and the head hint. A journal
// is read only along its authoritative epochs, always back to entry 1; each case below breaks one rule of that walk,
// against both readers (implementations.js): the reference store reader and the engine's.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import { ENTRIES, JOURNAL, NEXT_EPOCH, SCOPE, T, openingAfter, rechained, vector } from './helpers.js';
import { IMPLEMENTATIONS } from './implementations.js';
import { EPOCH_KEY, entryKey, headKey } from './reference-store.js';

/** Every rule of this file, against one reader. */
function rules({ readJournal, IntegrityError }) {
  const EPOCHS = vector('epochs.json');
  const LAST = ENTRIES.at(-1);

  const storeOf = (vectors) => new Map(vectors.map(({ key, record }) => [key, record]));
  const twoEpochs = () => storeOf([...JOURNAL.entries, ...EPOCHS.objects]);
  const unreadable = (store, problem) =>
    assert.rejects(
      () => readJournal(store, SCOPE),
      (error) => error instanceof IntegrityError && problem.test(error.message),
    );

  test('without epoch.json there is no journal to read', T, async () => {
    const store = twoEpochs();
    store.delete(EPOCH_KEY);
    await unreadable(store, /epoch\.json is missing/);
  });

  test('epoch.json must name the opening of its epoch, by key and digest', T, async () => {
    const store = twoEpochs();
    const record = store.get(EPOCH_KEY);
    store.set(EPOCH_KEY, { ...record, opening: { ...record.opening, entry: digestRecord(LAST) } });
    await unreadable(store, /not the entry the chain names/);
    store.set(EPOCH_KEY, { ...record, previous: null });
    await unreadable(store, /previous is not the opening's/);
  });

  test('an epoch that epoch.json does not name is never read', T, async () => {
    const store = storeOf(JOURNAL.entries);
    const [first] = ENTRIES;
    store.set(EPOCH_KEY, {
      schema: 'catalog-epoch/1',
      scope: SCOPE,
      epoch: first.epoch,
      generation: 1,
      previous: null,
      opening: { seq: 1, entry: digestRecord(first) },
    });
    const unactivated = EPOCHS.objects.filter(({ key }) => key.includes('/ep_5n8d2f6h9k3m7q1t4v0x/'));
    for (const { key, record } of unactivated) store.set(key, record);
    assert.deepEqual(
      (await readJournal(store, SCOPE)).map((entry) => entry.seq),
      ENTRIES.map((entry) => entry.seq),
    );
  });

  test('a head that names an entry after the last one is an integrity failure; one behind is a hint', T, async () => {
    const store = twoEpochs();
    const head = store.get(headKey('ep_5n8d2f6h9k3m7q1t4v0x'));
    store.set(headKey(head.epoch), { ...head, seq: head.seq + 1 });
    await unreadable(store, /after the last/);
    store.set(headKey(head.epoch), { ...head, seq: head.seq - 1 });
    assert.equal((await readJournal(store, SCOPE)).at(-1).seq, head.seq);
  });

  test('a gap in an earlier epoch stops the reader', T, async () => {
    const store = twoEpochs();
    store.delete(entryKey(ENTRIES[0].epoch, 4));
    await unreadable(store, /is missing/);
  });

  /** A store of `entries` (each at the key its record says, unless `keyOf` says otherwise) and an activation. */
  function storeWith(entries, activation, keyOf = (entry) => entryKey(entry.epoch, entry.seq)) {
    const store = new Map(entries.map((entry) => [keyOf(entry), entry]));
    store.set(EPOCH_KEY, activation);
    return store;
  }

  test(
    'an opening that epoch.json does not activate, under the current epoch, is an integrity failure',
    T,
    async () => {
      const store = twoEpochs();
      const chain = await readJournal(store, SCOPE);
      const foreign = openingAfter(chain, { epoch: 'ep_7h1k4m8q2t6v9x3z5b0d', at: '2026-01-07T10:00:00Z' });
      store.set(entryKey(NEXT_EPOCH, foreign.opening.seq), foreign.opening);
      await unreadable(store, /stored under another key/);
      const again = openingAfter(chain, { epoch: NEXT_EPOCH, at: '2026-01-07T10:00:00Z' });
      store.set(entryKey(NEXT_EPOCH, again.opening.seq), again.opening);
      await unreadable(store, /an opening that epoch\.json does not activate/);
    },
  );

  test('a head stored as JSON null is a head of no schema, not an absent head', T, async () => {
    const store = twoEpochs();
    store.set(headKey(NEXT_EPOCH), null);
    await unreadable(store, /unknown schema/);
  });

  test('an entry of the chain stored under a key of another epoch or sequence is an integrity failure', T, async () => {
    const misplaced = rechained(4, (entry) => ({ ...entry, epoch: 'ep_7h1k4m8q2t6v9x3z5b0d' }));
    const { opening, activation } = openingAfter(misplaced);
    const underFirstEpoch = (entry) => entryKey(entry === opening ? NEXT_EPOCH : ENTRIES[0].epoch, entry.seq);
    await unreadable(storeWith([...misplaced, opening], activation, underFirstEpoch), /stored under another key/);
  });

  test('an opening stored under another sequence than its own is an integrity failure', T, async () => {
    const { opening, activation } = openingAfter(ENTRIES);
    const wrongSeq = { ...activation, opening: { ...activation.opening, seq: opening.seq + 2 } };
    const keyOf = (entry) => entryKey(entry.epoch, entry === opening ? opening.seq + 2 : entry.seq);
    await unreadable(storeWith([...ENTRIES, opening], wrongSeq, keyOf), /stored under another key/);
  });

  test(
    'a head before its epoch opening, of another epoch or of another schema is an integrity failure',
    T,
    async () => {
      const store = twoEpochs();
      const head = store.get(headKey(NEXT_EPOCH));
      store.set(headKey(NEXT_EPOCH), { ...head, seq: ENTRIES.length });
      await unreadable(store, /before the opening of its epoch/);
      store.set(headKey(NEXT_EPOCH), { ...head, epoch: ENTRIES[0].epoch });
      await unreadable(store, /names the epoch/);
      store.set(headKey(NEXT_EPOCH), { ...head, schema: 'catalog-head/2' });
      await unreadable(store, /unknown schema/);
      store.set(headKey(NEXT_EPOCH), { ...head, snapshot: ENTRIES.length });
      await unreadable(store, /snapshot is reserved/);
    },
  );

  test('a chain that opens an epoch it already closed (A, B, A) is refused by the store reader', T, async () => {
    const toB = openingAfter(ENTRIES);
    const backToA = openingAfter([...ENTRIES, toB.opening], { epoch: ENTRIES[0].epoch, at: '2026-01-07T10:00:00Z' });
    const store = storeWith([...ENTRIES, toB.opening, backToA.opening], backToA.activation);
    await unreadable(store, /opens twice in one chain/);
  });

  test('malformed records in the store are integrity failures, never another error', T, async () => {
    const noScope = twoEpochs();
    const { scope: _scope, ...withoutScope } = noScope.get(EPOCH_KEY);
    noScope.set(EPOCH_KEY, withoutScope);
    await unreadable(noScope, /other fields than those of catalog-epoch\/1/);
    const badHead = twoEpochs();
    badHead.set(headKey(NEXT_EPOCH), { ...badHead.get(headKey(NEXT_EPOCH)), epoch: { toString: null } });
    await unreadable(badHead, /names the epoch \{"toString":null\}/);
    const fraction = twoEpochs();
    const key = entryKey(ENTRIES[0].epoch, 5);
    const entry = structuredClone(fraction.get(key));
    entry.changes[0].expect.rev = 1.5;
    fraction.set(key, entry);
    await unreadable(fraction, /is not canonical JSON/);
  });

  test('epoch.json and a head with fields of no schema are integrity failures', T, async () => {
    const extended = twoEpochs();
    extended.set(EPOCH_KEY, { ...extended.get(EPOCH_KEY), note: 'x' });
    await unreadable(extended, /other fields than those of catalog-epoch\/1/);
    const opening = twoEpochs();
    const record = opening.get(EPOCH_KEY);
    opening.set(EPOCH_KEY, { ...record, opening: { ...record.opening, note: 'x' } });
    await unreadable(opening, /opening is not \{seq, entry\}/);
    const badEpoch = twoEpochs();
    badEpoch.set(EPOCH_KEY, { ...badEpoch.get(EPOCH_KEY), previous: 'ep_bad' });
    await unreadable(badEpoch, /bad fields/);
    const head = twoEpochs();
    head.set(headKey(NEXT_EPOCH), { ...head.get(headKey(NEXT_EPOCH)), note: 'x' });
    await unreadable(head, /other fields than those of catalog-head\/1/);
  });

  test(
    'a malformed earlier opening on the chain is an integrity failure before any key is built from it',
    T,
    async () => {
      for (const previous of [{ toString: 0 }, 'ep_bad']) {
        const middle = openingAfter(ENTRIES).opening;
        middle.changes[0].previous = previous;
        middle.request.payload = digestRecord(middle.changes);
        const last = openingAfter([...ENTRIES, middle], {
          epoch: 'ep_7h1k4m8q2t6v9x3z5b0d',
          at: '2026-01-07T10:00:00Z',
        });
        const store = storeWith([...ENTRIES, middle, last.opening], last.activation);
        await unreadable(store, /epoch\.open names no epoch before it/);
      }
    },
  );

  test('an opening after entry 1 that names no epoch before it is an integrity failure', T, async () => {
    const middle = openingAfter(ENTRIES).opening;
    middle.changes[0].previous = null;
    middle.request.payload = digestRecord(middle.changes);
    const last = openingAfter([...ENTRIES, middle], { epoch: 'ep_7h1k4m8q2t6v9x3z5b0d', at: '2026-01-07T10:00:00Z' });
    await unreadable(
      storeWith([...ENTRIES, middle, last.opening], last.activation),
      /only entry 1 opens the first epoch/,
    );
    const { opening, activation } = openingAfter(ENTRIES);
    opening.changes[0].previous = null;
    opening.request.payload = digestRecord(opening.changes);
    const current = { ...activation, previous: null, opening: { ...activation.opening, entry: digestRecord(opening) } };
    await unreadable(storeWith([...ENTRIES, opening], current), /only entry 1 opens the first epoch/);
  });
}

for (const implementation of IMPLEMENTATIONS) describe(implementation.name, () => rules(implementation));
