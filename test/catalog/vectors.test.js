// Golden vectors of the media catalog contract (docs/contracts/media-catalog.md §10): every record serializes to
// the bytes its digest was taken from, the journal replays to the checked-in state, a store with two epochs reads
// as one chain, and page bindings have the digests the shared bindings module gives. The replay here is the small
// reference one (reference-*.js); the engine's replay is held to the same files.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalJson, digestRecord } from '@foliwake/versioned-repository/canonical';

import { bindingsDigest, hasBindings } from '../../dist/bindings/records.js';
import { isOccurrence } from '../../dist/bindings/occurrences.js';
import { usesKey } from '../../dist/bindings/store.js';
import { FILE_KINDS } from '../../dist/files/kinds.js';
import { AUDIO, ENTRIES, IMAGE, JOURNAL, SCOPE, STATE, T, assertVector, genesisOf, vector } from './helpers.js';
import { KINDS_4 } from './reference-entry.js';
import { replay } from './reference-replay.js';
import { EPOCH_KEY, GENESIS_KEY, MAX_SEQ, entryKey, readJournal, readStore } from './reference-store.js';

const EPOCHS = vector('epochs.json');
const BINDING = vector('binding.json');
const ENTRY_KEY = /^catalog\/v1\/journal\/ep_[0-9a-hjkmnp-tv-z]{20}\/\d{12}\.json$/;

const storeOf = (vectors) => new Map(vectors.map(({ key, record }) => [key, record]));

test('every journal entry has its key, its canonical bytes and its digest', T, () => {
  for (const entry of JOURNAL.entries) {
    assertVector(entry);
    assert.match(entry.key, ENTRY_KEY);
    assert.equal(entry.key, entryKey(entry.record.epoch, entry.record.seq));
  }
});

test('sizes are UTF-8 bytes: a title with a non-ASCII character counts its bytes', T, () => {
  const create = JOURNAL.entries[1];
  const text = canonicalJson(create.record);
  assert.match(create.record.changes[0].title, /[^\x00-\x7f]/);
  assert.equal(create.bytes, Buffer.byteLength(text, 'utf8'));
  assert.notEqual(create.bytes, text.length, 'UTF-16 code units are not bytes');
});

test('the entries are one chain: sequence numbers, prev digests and payload digests', T, () => {
  for (const [index, { record }] of JOURNAL.entries.entries()) {
    assert.equal(record.seq, index + 1);
    assert.equal(record.prev, index === 0 ? null : JOURNAL.entries[index - 1].digest);
    assert.equal(record.request.payload, digestRecord(record.changes));
  }
});

test('the journal replays to the checked-in state', T, () => {
  const state = replay(SCOPE, ENTRIES);
  assert.deepEqual(state, STATE.record);
  assert.equal(digestRecord(state), STATE.digest);
  assert.equal(state.seq, STATE.after_seq);
});

test('the state holds what the changes say: versions, edit, move with an alias, a second item', T, () => {
  const item = STATE.record.items[IMAGE];
  assert.equal(item.path, 'maneuvers/driver-left-arm');
  assert.deepEqual(item.aliases, ['signals/arm-left']);
  assert.deepEqual(item.tags, ['maneuvers', 'signals']);
  assert.equal(item.current, 2);
  assert.deepEqual(
    item.versions.map((version) => [version.n, version.class]),
    [
      [1, 'private'],
      [2, 'private'],
    ],
  );
  assert.equal(item.rev, 4);
  assert.equal(STATE.record.items[AUDIO].versions[0].class, 'media');
});

test('an entry whose expectation fails is void: it changes nothing and its request says why', T, () => {
  const voided = ENTRIES[5];
  const before = replay(SCOPE, ENTRIES.slice(0, 5));
  const after = replay(SCOPE, ENTRIES.slice(0, 6));
  assert.deepEqual(after.items, before.items);
  assert.deepEqual(after.requests[voided.request.id], {
    seq: voided.seq,
    payload: voided.request.payload,
    result: 'void',
    reason: 'item-changed',
  });
  assert.equal(after.journal_time, voided.request.at);
});

test('a reused request id: the first result stands and the later entry is recorded beside it', T, () => {
  const [first, reused] = [ENTRIES[2], ENTRIES[7]];
  assert.equal(reused.request.id, first.request.id);
  assert.equal(reused.request.at, first.request.at, 'the id carries its time; a retry keeps it');
  assert.notEqual(reused.request.payload, first.request.payload);
  const before = replay(SCOPE, ENTRIES.slice(0, 7));
  const after = replay(SCOPE, ENTRIES.slice(0, 8));
  assert.deepEqual(after.items, before.items);
  assert.deepEqual(after.requests[first.request.id], {
    seq: first.seq,
    payload: first.request.payload,
    result: 'applied',
    later: [{ seq: reused.seq, payload: reused.request.payload }],
  });
  assert.equal(after.journal_time, before.journal_time, 'an old id does not move journal time');
});

test('the changes of one entry apply together or not at all', T, () => {
  const both = ENTRIES[8];
  assert.equal(both.changes.length, 2);
  const before = replay(SCOPE, ENTRIES.slice(0, 8));
  assert.deepEqual(STATE.record.items, before.items, 'the first change, which held, did not survive');
  assert.equal(STATE.record.requests[both.request.id].reason, 'unknown-item');
});

test('a store with two epochs reads as one chain, walked back from the tip of the root', T, () => {
  for (const object of EPOCHS.objects) assertVector(object);
  const store = storeOf([...JOURNAL.entries, ...EPOCHS.objects]);
  const chain = readJournal(store, SCOPE);
  assert.deepEqual(
    chain.map((entry) => entryKey(entry.epoch, entry.seq)),
    EPOCHS.chain,
  );
  const [opening] = chain.filter((entry) => entry.seq === ENTRIES.length + 1);
  assert.notEqual(opening.epoch, ENTRIES[0].epoch, 'sequence numbers go on in the new epoch');
  const late = entryKey(ENTRIES[0].epoch, ENTRIES.length + 1);
  assert.ok(store.has(late) && !EPOCHS.chain.includes(late), 'the late write exists and is outside the chain');
  const state = replay(SCOPE, chain);
  assert.equal(digestRecord(state), EPOCHS.state.digest);
  assert.equal(state.seq, EPOCHS.state.after_seq);
  assert.equal(state.items[IMAGE].current, 3);
});

test('the root names the tip; its generation counts every root write of the store', T, () => {
  const root = EPOCHS.objects.find(({ key }) => key === EPOCH_KEY).record;
  const tip = EPOCHS.chain.at(-1);
  assert.equal(root.schema, 'catalog-epoch/2');
  assert.deepEqual([root.state, root.admin], ['active', null]);
  assert.equal(entryKey(root.epoch, root.tip.seq), tip);
  assert.equal(root.tip.entry, EPOCHS.objects.find(({ key }) => key === tip).digest);
  assert.equal(root.generation, EPOCHS.root_writes.length);
  assert.equal(EPOCHS.root_writes.filter((write) => write === 'commit').length, ENTRIES.length - 1 + 1);
});

test('candidate 12 exists, continues the tip, and is off the chain until a root names it', T, () => {
  const root = EPOCHS.objects.find(({ key }) => key === EPOCH_KEY).record;
  const key = entryKey(root.epoch, root.tip.seq + 1);
  const candidate = EPOCHS.objects.find((object) => object.key === key);
  assert.ok(candidate, 'the candidate is stored');
  assert.equal(candidate.record.prev, root.tip.entry);
  assert.ok(EPOCHS.off_chain.includes(key) && !EPOCHS.chain.includes(key));
  const state = replay(SCOPE, readJournal(storeOf([...JOURNAL.entries, ...EPOCHS.objects]), SCOPE));
  assert.equal(state.seq, root.tip.seq, 'the state ends at the tip');
});

test('genesis names entry 1, the entry the walk reaches last', T, () => {
  const genesis = EPOCHS.objects.find(({ key }) => key === GENESIS_KEY).record;
  const chain = readJournal(storeOf([...JOURNAL.entries, ...EPOCHS.objects]), SCOPE);
  assert.deepEqual(genesis, genesisOf(chain[0]));
  assert.equal(genesis.opening, JOURNAL.entries[0].digest);
});

test('roots at the last sequences: one successor key is left, then none', T, () => {
  const [open, full] = EPOCHS.boundaries;
  for (const { root } of EPOCHS.boundaries) assertVector(root);
  assert.equal(open.root.record.tip.seq, MAX_SEQ - 1);
  assert.equal(open.successor, entryKey(open.root.record.epoch, MAX_SEQ));
  assert.equal(full.root.record.tip.seq, MAX_SEQ);
  assert.equal(full.successor, null);
  assert.throws(() => entryKey(full.root.record.epoch, MAX_SEQ + 1), RangeError, 'no key is built beyond it');
  assert.throws(() => entryKey(full.root.record.epoch, 0), RangeError);
});

test('an empty store and an incomplete bootstrap read as the empty state', T, () => {
  const empty = replay(SCOPE, []);
  assert.deepEqual(readStore(new Map(), SCOPE), { status: 'uninitialized', bootstrap: 'none', entries: [] });
  const genesis = EPOCHS.objects.find(({ key }) => key === GENESIS_KEY);
  const incomplete = storeOf([JOURNAL.entries[0], genesis]);
  assert.deepEqual(readStore(incomplete, SCOPE), { status: 'uninitialized', bootstrap: 'incomplete', entries: [] });
  assert.deepEqual(replay(SCOPE, readJournal(incomplete, SCOPE)), empty);
});

test('page bindings: entry, uses record and bindings digest of the shared bindings module', T, () => {
  for (const page of BINDING.pages) {
    assertVector(page.uses);
    assert.equal(page.uses.key, usesKey('assets', page.uses.digest));
    assert.equal(page.metadata.assets.uses, page.uses.digest);
    assert.equal(bindingsDigest(page.metadata), page.bindings_digest, page.name);
    for (const use of page.uses.record.uses) {
      assert.ok(isOccurrence(use.occ), use.occ);
      assert.ok(Object.hasOwn(page.metadata.assets.versions, use.to), `${use.occ} binds a listed version`);
    }
  }
  assert.equal(hasBindings({ title: 'A page without items' }), false);
  assert.equal(bindingsDigest({ title: 'A page without items' }), null);
});

test('bound versions are the state current ones, and only deliverable ones are served', T, () => {
  for (const page of BINDING.pages) {
    for (const [key, facts] of Object.entries(page.metadata.assets.versions)) {
      const [id, n] = key.split('@');
      const { sha256, ext, bytes, class: keyClass } = STATE.record.items[id].versions[Number(n) - 1];
      assert.deepEqual(facts, { sha256, ext, kind: STATE.record.items[id].kind, bytes, class: keyClass });
      const mediaKey = `media/${sha256}.${ext}`;
      const listed = (page.media ?? []).includes(mediaKey);
      const served = Object.hasOwn(page.metadata.files ?? {}, `asset:~${key}`);
      assert.equal(listed, keyClass === 'media', `${key}: in media only when deliverable`);
      assert.equal(served, keyClass === 'media', `${key}: in metadata.files only when deliverable`);
    }
  }
});

test('a changed took value changes the uses record, and so the bindings digest', T, () => {
  const [page] = BINDING.pages;
  const edited = structuredClone(page.uses.record);
  edited.uses[0].took.alt = 'Another text.';
  const uses = digestRecord(edited);
  assert.notEqual(uses, page.uses.digest);
  const metadata = { assets: { ...page.metadata.assets, uses } };
  assert.notEqual(bindingsDigest(metadata), page.bindings_digest);
});

test('the kinds table of the contract is the engine registry: extensions and classes', T, () => {
  const registry = Object.fromEntries(
    FILE_KINDS.map((kind) => [
      kind.id,
      {
        exts: kind.formats.map((format) => format.ext.slice(1)),
        class: kind.variants === 'image' ? 'private' : 'media',
      },
    ]),
  );
  // The one kind of items that is no format of the registry: a file that is only downloaded.
  const { file, ...checked } = KINDS_4;
  assert.deepEqual(checked, registry);
  assert.deepEqual(file, { exts: ['fwdl'], class: 'media' });
});
