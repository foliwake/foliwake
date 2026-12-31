import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pagedResults, visibleRows } from '../../dist/core/redirects/list-cache.js';
import { windowOf } from '../../dist/core/redirects/page.js';
import { coreErrorOf } from '../core/helpers.js';

// Each row costs its 16 bytes of text and 128 of overhead. The empty summary costs 132.
const ROW = 144;
const SUMMARY = 132;
const name = (i) => 'row-' + String(i).padStart(4, '0');

function counted(total) {
  const state = { builds: 0 };
  async function build() {
    state.builds++;
    const { entry, add } = visibleRows();
    for (let i = 0; i < total; i++) add({ n: name(i) });
    return { ...entry, summary: null };
  }
  return { state, build };
}

async function readAll(paged, key, build, limit) {
  const seen = [];
  let cursor;
  do {
    const input = { limit, cursor };
    const answer = windowOf(await paged('list', input, key, build), input, key);
    seen.push(...answer.page.map((row) => row.n));
    cursor = answer.cursor;
  } while (cursor);
  return seen;
}

test('a result is computed once for all its pages and again for a new first page', async () => {
  const paged = pagedResults(1024 * 1024);
  const { state, build } = counted(250);
  const names = Array.from({ length: 250 }, (_, i) => name(i));
  assert.deepEqual(await readAll(paged, 'a', build, 100), names);
  assert.equal(state.builds, 1);
  assert.deepEqual(await readAll(paged, 'a', build, 7), names);
  assert.equal(state.builds, 2);
});

test('a result over the budget is computed once for each part that fits, never for each page', async () => {
  const budget = SUMMARY + 100 * ROW;
  const paged = pagedResults(budget);
  const { state, build } = counted(1000);
  const seen = await readAll(paged, 'large', build, 10);
  assert.deepEqual(
    seen,
    Array.from({ length: 1000 }, (_, i) => name(i)),
  );
  assert.equal(state.builds, 10);
});

test('a result of one page is not kept, and a key never answers for another', async () => {
  const paged = pagedResults(1024 * 1024);
  const small = counted(3);
  await paged('list', {}, 'small', small.build);
  await paged('list', { cursor: 'f'.repeat(64) + '_1' }, 'small', small.build);
  assert.equal(small.state.builds, 2);
  const a = counted(30);
  const b = counted(20);
  const first = { limit: 10 };
  const { cursor } = windowOf(await paged('list', first, 'a', a.build), first, 'a');
  const next = { limit: 10, cursor };
  const other = await paged('list', next, 'b', b.build);
  assert.equal(other.total, 20);
  assert.equal(b.state.builds, 1);
  const { coreError } = await coreErrorOf(Promise.resolve().then(() => windowOf(other, next, 'b')));
  assert.equal(coreError.code, 'CURSOR_STALE');
  const kind = await paged('review', next, 'a', b.build);
  assert.equal(kind.total, 20);
  assert.equal(b.state.builds, 2);
  assert.equal((await paged('list', next, 'a', a.build)).total, 30);
  assert.equal(a.state.builds, 1);
});

test('at most four results are kept, the least recently used goes first, within the budget', async () => {
  const paged = pagedResults(4 * (SUMMARY + 10 * ROW));
  const sets = new Map(['a', 'b', 'c', 'd', 'e'].map((key) => [key, counted(10)]));
  const first = { limit: 5 };
  const next = { limit: 5, cursor: 'f'.repeat(64) + '_5' };
  const start = (key, set = sets.get(key)) => paged('list', first, key, set.build);
  const more = (key, set = sets.get(key)) => paged('list', next, key, set.build);
  for (const key of ['a', 'b', 'c', 'd']) await start(key);
  await more('a');
  await start('e');
  for (const key of ['a', 'c', 'd', 'e']) await more(key);
  assert.deepEqual(
    [...sets.values()].map(({ state }) => state.builds),
    [1, 1, 1, 1, 1],
  );
  await more('b');
  assert.equal(sets.get('b').state.builds, 2);
  const large = counted(20);
  await start('large', large);
  await more('large', large);
  assert.equal(large.state.builds, 1);
  await more('b');
  assert.equal(sets.get('b').state.builds, 2);
  await more('e');
  assert.equal(sets.get('e').state.builds, 1);
  await more('c');
  assert.equal(sets.get('c').state.builds, 2);
});

test('callers of the same result at the same time wait for one computation', async () => {
  const paged = pagedResults(1024 * 1024);
  const { state, build } = counted(30);
  const answers = await Promise.all([1, 2, 3].map(() => paged('list', { limit: 10 }, 'a', build)));
  assert.equal(state.builds, 1);
  for (const answer of answers) assert.equal(answer.read(29, 30)[0].n, name(29));
});

test('a failure is not kept and does not block the next computation', async () => {
  const paged = pagedResults(1024 * 1024);
  const { state, build } = counted(30);
  let fail = true;
  const flaky = async () => {
    if (fail) throw new Error('unreadable');
    return build();
  };
  const input = { limit: 10 };
  const both = await Promise.allSettled([paged('list', input, 'a', flaky), paged('list', input, 'a', flaky)]);
  assert.deepEqual(
    both.map(({ status }) => status),
    ['rejected', 'rejected'],
  );
  fail = false;
  const { cursor } = windowOf(await paged('list', input, 'a', flaky), input, 'a');
  assert.equal(state.builds, 1);
  await paged('list', { limit: 10, cursor }, 'a', flaky);
  assert.equal(state.builds, 1);
});

test('a malformed cursor is refused before anything is computed', async () => {
  const paged = pagedResults(1024 * 1024);
  const { state, build } = counted(30);
  for (const cursor of ['x', 'f'.repeat(64) + '_0', 'f'.repeat(64) + '_1234567']) {
    const { coreError } = await coreErrorOf(paged('list', { cursor }, 'a', build));
    assert.equal(coreError.code, 'CURSOR_INVALID');
  }
  assert.equal(state.builds, 0);
});
