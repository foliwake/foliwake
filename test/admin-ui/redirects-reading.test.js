import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { continuePage } = await importSource('screens/redirects/use-paged.ts');
const { compatible, readers, readScreen, rowsFor, tryAddress } = await importSource(
  'screens/redirects/use-redirects.ts',
);
const { headText } = await importSource('screens/redirects/words.ts');
const query = { version: 0, view: 'preview', find: '' };

function read(core, question = query, show, signal = new AbortController().signal) {
  return readScreen(core, 'paper', question, signal, show);
}

function filter(core, question) {
  return readers(core, 'paper').page(question, new AbortController().signal);
}

function server() {
  const heads = { live: 'L1', preview: 'P1' };
  const lists = [];
  const checks = [];
  const tries = [];
  const core = {
    async redirectsList(_, input) {
      lists.push(input);
      const live = heads.live === 'L1' ? 1 : 2;
      const sizes = { preview: 2, live, changes: 2 - live };
      const total = input.find ? 0 : sizes[input.channel];
      return { ...heads, rows: [], total, cursor: null, withheld: 0 };
    },
    async redirectsCheck(_, channel) {
      checks.push(channel);
      return { release: heads[channel], problems: [], total: 0, cursor: null };
    },
    async redirectsTry(_, channel, [path]) {
      tries.push([channel, path]);
      const release = heads[channel];
      return { answers: [{ release, reason: release === 'L1' ? 'absent' : 'redirect' }] };
    },
  };
  return { heads, core, lists, checks, tries };
}

test('publication between the counts cannot combine the old live count with the new comparison', async () => {
  const { core, heads, lists } = server();
  const list = core.redirectsList;
  core.redirectsList = async (site, input) => {
    const page = await list(site, input);
    if (input.channel === 'live') heads.live = 'L2';
    return page;
  };
  const early = [];
  const reading = await read(core, query, (part) => early.push(headText(part.counts)));
  assert.ok(early.includes('Preview: 2 rows.'));
  assert.ok(early.includes('Live: 1 row. Preview: 2 rows.'));
  assert.ok(early.every((text) => !text.includes('same')));
  assert.equal(headText(reading.counts), 'Live: 2 rows. Preview: 2 rows. They are the same.');
  assert.equal(reading.rows.answer.live, 'L2');
  assert.equal(lists.filter(({ channel }) => channel === 'live').length, 2);
});

test('a late check against another preview is read again', async () => {
  const { core, heads, checks } = server();
  const check = core.redirectsCheck;
  core.redirectsCheck = async (...args) => {
    heads.preview = 'P2';
    return check(...args);
  };
  const reading = await read(core);
  assert.deepEqual(checks, ['preview', 'preview']);
  assert.equal(reading.rows.answer.preview, 'P2');
  assert.equal(reading.check.answer.told.release, 'P2');
});

test('a changed release on a filter needs a new reading, while Try answers on its own', async () => {
  const { core, heads, checks, tries, lists } = server();
  const first = await read(core);
  heads.preview = 'P2';
  const page = await filter(core, { ...query, find: 'bridge' });
  assert.equal(compatible(first, page.rows.answer), false);
  const filtered = await read(core, page.question);
  assert.equal(filtered.check.answer.told.release, 'P2');
  assert.equal(filtered.counts.heads.preview, 'P2');
  heads.live = 'L2';
  const count = lists.length;
  const path = '/news/soon';
  const tried = await tryAddress(core, 'paper', path);
  assert.equal(tried.live.release, 'L2');
  assert.equal(filtered.rows.answer.live, 'L1');
  assert.equal(lists.length, count);
  assert.equal(checks.length, 2);
  assert.equal(tries.length, 2);
  const [again, repeated] = await Promise.all([read(core, filtered.question), tryAddress(core, 'paper', path)]);
  assert.equal(again.rows.answer.live, 'L2');
  assert.equal(repeated.live.release, 'L2');
  assert.equal(checks.length, 3);
  assert.equal(tries.length, 4);
});

test('a refresh repeats the submitted address and replaces its live miss', async () => {
  const { core, heads, tries } = server();
  const before = await tryAddress(core, 'paper', '/news/soon');
  heads.live = 'L2';
  const after = await tryAddress(core, 'paper', before.path);
  assert.equal(before.live.reason, 'absent');
  assert.equal(after.live.reason, 'redirect');
  assert.deepEqual(tries.slice(2), [
    ['live', '/news/soon'],
    ['preview', '/news/soon'],
  ]);
});

test('continued release changes stop after two retries', async () => {
  const { core, checks } = server();
  const check = core.redirectsCheck;
  core.redirectsCheck = async (...args) => ({ ...(await check(...args)), release: 'different' });
  await assert.rejects(read(core), /releases keep changing/);
  assert.equal(checks.length, 3);
});

test('the displayed page contributes its count and visibility, but a search never counts the table', async () => {
  for (const view of ['live', 'preview', 'changes']) {
    const { core, lists } = server();
    const list = core.redirectsList;
    core.redirectsList = async (site, input) => {
      const page = await list(site, input);
      if (!input.limit) page.withheld = 3;
      return page;
    };
    const first = await read(core, { ...query, view });
    assert.deepEqual(lists.map(({ channel }) => channel).sort(), ['changes', 'live', 'preview']);
    assert.equal(first.counts[view].withheld, 3);
    const next = await filter(core, { ...query, view, find: 'missing' });
    assert.equal(next.rows.answer.total, 0);
    assert.ok(compatible(first, next.rows.answer));
    assert.equal(first.counts[view].withheld, 3);
    assert.equal(lists.at(-1).find, 'missing');
    assert.equal(lists.length, 4);
    const refreshed = await read(core, { ...next.question, version: 1 });
    assert.equal(refreshed.counts.preview.rows, 2);
    assert.equal(lists.length, 8);
  }
});

test('a missing release costs no comparison, and an absent withheld count stays unknown', async () => {
  const { core, heads, lists, checks } = server();
  const list = core.redirectsList;
  core.redirectsList = async (...args) => ({ ...(await list(...args)), withheld: undefined });
  heads.live = 'L2';
  const first = await read(core);
  assert.equal(first.counts.changes.withheld, undefined);
  assert.match(headText(first.counts), /No visible changes/);
  heads.preview = null;
  const second = await read(core, { ...query, view: 'live' });
  assert.equal(second.counts.preview, null);
  assert.equal(second.counts.changes, null);
  assert.equal(checks.at(-1), 'live');
  assert.equal(lists.length, 4);
});

test('cancellation before settlement never inspects the returned page or starts another count', async () => {
  const { core, lists } = server();
  const control = new AbortController();
  let touched = false;
  core.redirectsList = async () => {
    control.abort();
    return {
      get live() {
        touched = true;
      },
    };
  };
  await assert.rejects(read(core, query, null, control.signal), { name: 'AbortError' });
  assert.equal(touched, false);
  assert.equal(lists.length, 0);
});

test('a settled page, even empty or failed, is visible only for the same view and search', async () => {
  const { core } = server();
  const before = await read(core);
  assert.equal(rowsFor(before, { ...query, version: 1 }), before.rows);
  for (const view of ['changes', 'live']) assert.equal(rowsFor(before, { ...query, view }), undefined);
  const changed = { ...query, find: 'missing' };
  assert.equal(rowsFor(before, changed), undefined);
  const empty = await filter(core, changed);
  assert.equal(rowsFor(empty, changed).answer.total, 0);
  assert.equal(rowsFor(empty, query), undefined);
  core.redirectsList = async () => {
    throw new Error('damaged');
  };
  const failed = await filter(core, query);
  assert.equal(rowsFor(failed, query).failure.message, 'damaged');
  assert.equal(rowsFor(failed, changed), undefined);
});

test('both the rows and the check discard late continuations and restart on changed releases', async () => {
  for (const key of ['preview', 'release']) {
    const first = { [key]: 'P1', rows: [1], cursor: 'next' };
    const next = { [key]: 'P2', rows: [2], cursor: null };
    const matches = (a, b) => a[key] === b[key];
    const more = (promise, signal) => continuePage(first, first.rows, 'next', promise, signal, matches);
    for (const fail of [true, false]) {
      const gate = Promise.withResolvers();
      const control = new AbortController();
      const pending = more(gate.promise, control.signal);
      control.abort();
      if (fail) gate.reject(new Error('late failure'));
      else gate.resolve(next);
      assert.equal(await pending, null);
    }
    const { signal } = new AbortController();
    assert.equal(await more(Promise.resolve(next), signal), 'restart');
    const same = { ...next, [key]: 'P1' };
    assert.deepEqual((await more(Promise.resolve(same), signal)).rows, [1, 2]);
  }
});

test('a check that finishes first cannot settle the counts until the comparison also answers', async () => {
  const { core } = server();
  const waiting = Promise.withResolvers();
  const checked = Promise.withResolvers();
  const list = core.redirectsList;
  core.redirectsList = async (site, input) => {
    if (input.channel === 'changes') await waiting.promise;
    return list(site, input);
  };
  const check = core.redirectsCheck;
  core.redirectsCheck = async (...args) => {
    const answer = await check(...args);
    checked.resolve();
    return answer;
  };
  let settled = false;
  let shown;
  const reading = read(core, query, (part) => (shown = part)).then((answer) => {
    settled = true;
    return answer;
  });
  await checked.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(shown.check.answer.told.release, 'P1');
  assert.equal(shown.counts.changes, null);
  waiting.resolve();
  assert.equal((await reading).counts.changes.rows, 1);
});

test('the default view on a live-only site reads live once, as a full page', async () => {
  const { core, heads, lists, checks } = server();
  heads.preview = null;
  const first = await read(core, { ...query, automatic: true });
  assert.equal(first.question.view, 'live');
  assert.equal(first.counts.live.rows, 1);
  assert.deepEqual(
    lists.map(({ channel, limit }) => [channel, limit]),
    [
      ['preview', undefined],
      ['live', undefined],
    ],
  );
  assert.deepEqual(checks, ['live']);
});

test('rows and counts arrive while the source is held, with the comparison still pending', async () => {
  const { core } = server();
  const gate = Promise.withResolvers();
  const check = core.redirectsCheck;
  core.redirectsCheck = async (...args) => {
    await gate.promise;
    return check(...args);
  };
  let shown;
  const reading = read(core, query, (part) => (shown = part));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shown.rows.answer.total, 2);
  assert.equal(shown.check, undefined);
  assert.equal(headText(shown.counts), 'Live: 1 row. Preview: 2 rows.');
  gate.resolve();
  assert.equal(headText((await reading).counts), 'Live: 1 row. Preview: 2 rows. 1 row differs.');
});
