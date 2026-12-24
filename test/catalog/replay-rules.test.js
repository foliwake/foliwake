// The replay rules of the media catalog contract (docs/contracts/media-catalog.md §3–§4) beyond the golden
// journal: what stops a replay (integrity), what makes an entry void and why, request times and their boundary,
// key classes of versions, and moves. Each case appends to or alters the golden journal, and runs against both
// readers (implementations.js): the reference replay and the engine's.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import {
  ENTRIES,
  IMAGE,
  NEXT_EPOCH,
  SCOPE,
  STATE,
  T,
  addPicture,
  appended,
  nextEntry,
  openingAfter,
  rechained,
  requestId,
} from './helpers.js';
import { IMPLEMENTATIONS } from './implementations.js';
import { DAY_MS } from './reference-replay.js';

/** Every rule of this file, against one reader. */
function rules({ replay, IntegrityError }) {
  const AT = '2026-01-06T09:00:00Z';
  const LAST = ENTRIES.at(-1);
  const replayed = (request) => replay(SCOPE, appended(request));
  const resultOf = (request) => replayed({ at: AT, ...request }).requests[request.id ?? requestId(request.at ?? AT)];
  const stops = (entries, problem) =>
    assert.throws(
      () => replay(SCOPE, entries),
      (error) => error instanceof IntegrityError && problem.test(error.message),
    );
  const secondsBefore = (time, seconds) => new Date(Date.parse(time) - seconds * 1000).toISOString().slice(0, 19) + 'Z';

  test('a broken chain, another scope, a wrong payload digest or a missing first entry stop the replay', T, () => {
    const brokenChain = structuredClone(ENTRIES);
    brokenChain[3].prev = brokenChain[1].prev;
    stops(brokenChain, /prev is not/);
    stops(
      rechained(2, (entry) => ({ ...entry, scope: { ...entry.scope, site: 'other' } })),
      /another scope/,
    );
    stops(
      rechained(2, (entry) => ({ ...entry, changes: [addPicture(1)] })),
      /payload digest/,
    );
    stops(ENTRIES.slice(1), /expected 1/);
  });

  test('a request whose time is not the one its id carries stops the replay before time moves', T, () => {
    stops(
      appended({ id: requestId('2026-01-05T10:00:00Z'), at: AT, changes: [addPicture(4)] }),
      /not the time in the request id/,
    );
    stops(appended({ id: LAST.request.id, at: AT, changes: [addPicture(4)] }), /not the time in the request id/);
  });

  test('request times are UTC to the second; ids follow their grammar', T, () => {
    const millis = '2026-01-06T09:00:00.000Z';
    stops(appended({ id: requestId('2026-01-06T09:00:00Z'), at: millis, changes: [addPicture(4)] }), /not a UTC time/);
    stops(appended({ at: '2026-02-30T09:00:00Z', changes: [addPicture(4)] }), /not a UTC time/);
    stops(appended({ at: AT, id: requestId(AT, 'ABCDEF012345'), changes: [addPicture(4)] }), /request.id is not/);
    stops(appended({ at: AT, id: requestId(AT, '0f1e2d3c4b5'), changes: [addPicture(4)] }), /request.id is not/);
  });

  test('expiry: exactly 24 hours behind journal time still applies, one second more is void', T, () => {
    const journalTime = STATE.record.journal_time;
    const atBoundary = secondsBefore(journalTime, DAY_MS / 1000);
    assert.equal(resultOf({ at: atBoundary, changes: [addPicture(4)] }).result, 'applied');
    const beyond = secondsBefore(journalTime, DAY_MS / 1000 + 1);
    assert.deepEqual(resultOf({ at: beyond, changes: [addPicture(4)] }), {
      seq: LAST.seq + 1,
      payload: digestRecord([addPicture(4)]),
      result: 'void',
      reason: 'request-expired',
    });
    const state = replayed({ at: beyond, changes: [addPicture(4)] });
    assert.equal(state.journal_time, journalTime, 'an expired entry does not move journal time back');
    assert.deepEqual(state.items, STATE.record.items);
  });

  test('an unknown change stops the replay, also behind a failed expectation or a reused id', T, () => {
    const unknown = { op: 'item.paint', item: IMAGE, expect: { rev: 4 } };
    stops(appended({ at: AT, changes: [addPicture(1), unknown] }), /does not know: "item\.paint"/);
    stops(appended({ at: AT, changes: [unknown] }), /does not know: "item\.paint"/);
    const reused = ENTRIES[2].request;
    stops(appended({ id: reused.id, at: reused.at, changes: [unknown] }), /does not know: "item\.paint"/);
  });

  test('a change named like an inherited property is unknown', T, () => {
    for (const op of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      stops(
        appended({ at: AT, changes: [{ op, item: IMAGE, expect: { rev: 4 } }] }),
        new RegExp(`does not know: "${op}"`),
      );
    }
  });

  test('fields a reader does not know stop the replay: in a change, in an edit, a job', T, () => {
    stops(appended({ at: AT, changes: [{ ...addPicture(4), note: 'x' }] }), /other fields than/);
    const credit = { op: 'item.edit', item: IMAGE, expect: { rev: 4 }, set: { fields: { credit: 'Someone' } } };
    stops(appended({ at: AT, changes: [credit] }), /field this reader does not know/);
    stops(appended({ at: AT, changes: [addPicture(4)], job: { id: 'jb_1', generation: 1 } }), /knows no jobs/);
    stops(appended({ at: AT, changes: [] }), /not a list of changes/);
  });

  test('an image original is private: a version that says otherwise stops the replay', T, () => {
    stops(appended({ at: AT, changes: [addPicture(4, { class: 'media' })] }), /must be private/);
    const create = {
      op: 'item.create',
      item: 'as_0f6d4n9b5c1x7q2m8k3v',
      kind: 'image',
      path: 'signals/arm-right',
      title: 'Arm signal, right turn',
      version: { sha256: '2'.repeat(64), ext: 'png', bytes: 2048, class: 'media' },
    };
    stops(appended({ at: AT, changes: [create] }), /must be private/);
    stops(
      appended({ at: AT, changes: [{ ...create, version: { ...create.version, ext: 'mp3' } }] }),
      /not a format of the kind image/,
    );
    stops(appended({ at: AT, changes: [addPicture(4, { ext: 'tiff' })] }), /format of no kind/);
  });

  test('a version of another kind than its item is void', T, () => {
    const sound = { sha256: '3'.repeat(64), ext: 'mp3', bytes: 4096, class: 'media' };
    const result = resultOf({ changes: [{ ...addPicture(4), version: sound }] });
    assert.equal(result.reason, 'kind-differs');
  });

  test('epoch.open stands alone, continues the chain and opens a new epoch', T, () => {
    const open = { op: 'epoch.open', previous: LAST.epoch, last_seq: LAST.seq, last_entry: digestRecord(LAST) };
    const epoch = 'ep_5n8d2f6h9k3m7q1t4v0x';
    assert.equal(replayed({ at: AT, epoch, changes: [open] }).epoch, epoch);
    stops(appended({ at: AT, epoch, changes: [open, addPicture(4)] }), /shares its entry/);
    stops(appended({ at: AT, changes: [open] }), /opens the epoch it is in/);
    stops(appended({ at: AT, epoch, changes: [{ ...open, previous: epoch }] }), /does not name the epoch before it/);
    stops(appended({ at: AT, epoch, changes: [{ ...open, last_seq: LAST.seq - 1 }] }), /last sequence/);
    stops(appended({ at: AT, epoch, changes: [{ ...open, last_entry: LAST.prev }] }), /last entry/);
    stops(appended({ at: AT, epoch, changes: [addPicture(4)] }), /another epoch/);
  });

  test('the first entry of a journal opens its epoch', T, () => {
    const first = { ...ENTRIES[1], seq: 1, prev: null };
    stops([first], /must open an epoch/);
  });

  test('a move to the current path is void; a move back onto an own alias swaps them', T, () => {
    const move = (to) => ({ op: 'item.move', item: IMAGE, expect: { rev: 4 }, to });
    const same = replayed({ at: AT, changes: [move('maneuvers/driver-left-arm')] });
    assert.equal(same.requests[requestId(AT)].reason, 'same-path');
    assert.deepEqual(same.items, STATE.record.items);
    const back = replayed({ at: AT, changes: [move('signals/arm-left')] }).items[IMAGE];
    assert.equal(back.path, 'signals/arm-left');
    assert.deepEqual(back.aliases, ['maneuvers/driver-left-arm']);
    assert.equal(back.rev, 5);
  });

  test('a path or alias of one item cannot be taken by another', T, () => {
    const create = (path) => ({
      op: 'item.create',
      item: 'as_0f6d4n9b5c1x7q2m8k3v',
      kind: 'image',
      path,
      title: 'Another picture',
      version: { sha256: '4'.repeat(64), ext: 'png', bytes: 2048, class: 'private' },
    });
    assert.equal(resultOf({ changes: [create('signals/arm-left')] }).reason, 'name-taken');
    assert.equal(resultOf({ changes: [create('maneuvers/driver-left-arm')] }).reason, 'name-taken');
    const moveOnto = { op: 'item.move', item: IMAGE, expect: { rev: 4 }, to: 'signals/arm-left-spoken' };
    assert.equal(resultOf({ changes: [moveOnto] }).reason, 'name-taken');
  });

  test('an id that exists cannot be created again', T, () => {
    const again = {
      op: 'item.create',
      item: IMAGE,
      kind: 'image',
      path: 'signals/arm-other',
      title: 'Again',
      version: { sha256: '5'.repeat(64), ext: 'png', bytes: 2048, class: 'private' },
    };
    assert.equal(resultOf({ changes: [again] }).reason, 'item-exists');
  });

  test('one more entry after a void one goes on from the same state', T, () => {
    const entries = appended({ at: AT, changes: [addPicture(4)] });
    const next = nextEntry(entries, { at: '2026-01-06T09:05:00Z', changes: [addPicture(5)] });
    const state = replay(SCOPE, [...entries, next]);
    assert.equal(state.items[IMAGE].current, 4);
    assert.equal(state.items[IMAGE].rev, 6);
  });

  test('an opening is never void: a reused or an expired opening request stops the replay', T, () => {
    const reused = openingAfter(ENTRIES, { id: LAST.request.id, at: LAST.request.at });
    stops([...ENTRIES, reused.opening], /an opening cannot be void \(request-reused\)/);
    const afterReused = nextEntry([...ENTRIES, reused.opening], { at: AT, changes: [addPicture(4)] });
    stops([...ENTRIES, reused.opening, afterReused], /an opening cannot be void \(request-reused\)/);
    const old = secondsBefore(STATE.record.journal_time, DAY_MS / 1000 + 1);
    const expired = openingAfter(ENTRIES, { at: old });
    stops([...ENTRIES, expired.opening], /an opening cannot be void \(request-expired\)/);
    const afterExpired = nextEntry([...ENTRIES, expired.opening], { at: AT, changes: [addPicture(4)] });
    stops([...ENTRIES, expired.opening, afterExpired], /an opening cannot be void \(request-expired\)/);
  });

  test('a fresh opening ends in the epoch it opens, and the next entry of that epoch applies', T, () => {
    const { opening } = openingAfter(ENTRIES);
    const next = nextEntry([...ENTRIES, opening], { at: '2026-01-07T09:05:00Z', changes: [addPicture(4)] });
    const state = replay(SCOPE, [...ENTRIES, opening, next]);
    assert.equal(state.epoch, NEXT_EPOCH);
    assert.equal(state.items[IMAGE].current, 3);
  });

  test('ids, kinds and epochs that are not strings are never coerced into one', T, () => {
    stops(appended({ at: AT, changes: [{ ...addPicture(4), item: [IMAGE] }] }), /bad item id/);
    const create = {
      op: 'item.create',
      item: 'as_0f6d4n9b5c1x7q2m8k3v',
      kind: ['image'],
      path: 'signals/arm-right',
      title: 'Arm signal, right turn',
      version: { sha256: '6'.repeat(64), ext: 'png', bytes: 2048, class: 'private' },
    };
    stops(appended({ at: AT, changes: [create] }), /unknown kind/);
    stops(appended({ at: AT, changes: [{ ...create, kind: 'image', item: [create.item] }] }), /bad item id/);
    const open = { op: 'epoch.open', previous: [LAST.epoch], last_seq: LAST.seq, last_entry: digestRecord(LAST) };
    stops(appended({ at: AT, epoch: NEXT_EPOCH, changes: [open] }), /bad previous epoch/);
    stops(
      appended({ at: AT, changes: [{ ...addPicture(4), version: { ...addPicture(4).version, ext: ['png'] } }] }),
      /extension or class is not a text/,
    );
  });

  test('a value with an own toString that is no function is shown, never called', T, () => {
    const create = {
      op: 'item.create',
      item: 'as_0f6d4n9b5c1x7q2m8k3v',
      kind: 'image',
      path: { toString: null },
      title: 'Arm signal, right turn',
      version: { sha256: '7'.repeat(64), ext: 'png', bytes: 2048, class: 'private' },
    };
    stops(appended({ at: AT, changes: [create] }), /item\.create: bad path \{"toString":null\}/);
    const move = { op: 'item.move', item: IMAGE, expect: { rev: 4 }, to: { toString: null } };
    stops(appended({ at: AT, changes: [move] }), /item\.move: bad path/);
    stops(appended({ at: AT, changes: [{ op: { toString: null } }] }), /a change has no op/);
  });
}

for (const implementation of IMPLEMENTATIONS) describe(implementation.name, () => rules(implementation));

test('tags keep their duplicates: both readers replay one sorted list, with one state digest', T, () => {
  const edit = { op: 'item.edit', item: IMAGE, expect: { rev: 4 }, set: { tags: ['winter', 'road', 'winter'] } };
  const entries = appended({ at: '2026-01-06T09:00:00Z', changes: [edit] });
  const states = IMPLEMENTATIONS.map(({ replay }) => replay(SCOPE, entries));
  for (const state of states) assert.deepEqual(state.items[IMAGE].tags, ['road', 'winter', 'winter']);
  assert.equal(digestRecord(states[0]), digestRecord(states[1]));
});

test('many moves of one item: aliases are a set, the same in both readers', T, () => {
  let entries = [...ENTRIES];
  for (let n = 0; n < 40; n += 1) {
    const to = n % 3 === 2 ? 'signals/arm-left' : `moves/m${n}`;
    const move = { op: 'item.move', item: IMAGE, expect: { rev: 4 + n }, to };
    const id = requestId('2026-01-06T09:00:00Z', String(n).padStart(12, '0'));
    entries = [...entries, nextEntry(entries, { at: '2026-01-06T09:00:00Z', id, changes: [move] })];
  }
  const [reference, engine] = IMPLEMENTATIONS.map(({ replay }) => replay(SCOPE, entries));
  assert.equal(reference.items[IMAGE].rev, 44, 'every move applied');
  assert.deepEqual(engine.items[IMAGE], reference.items[IMAGE]);
  assert.equal(digestRecord(engine), digestRecord(reference));
});
