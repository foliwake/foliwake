// What bounds a storage graph request, against a store that is slow, hangs or holds a huge page, on a fake clock: the
// answer comes at the deadline at the latest and says what was not done; a hung call keeps the site's slot, and
// nothing that settles later changes an answer or the cache. Then the cache itself.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { storageGraphSchema } from '../../dist/core/sites/storage-graph-schema.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createFakeClock, deferred, settle, watchdog } from '../helpers/fake-clock.js';
import { SR, copy, makeSite, page, requestOf, spied } from './graph-site.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'storage-graph-budget-'));
after(() => rm(ROOT, { recursive: true, force: true }));
let dirs = 0;

const manyCopies = (count, from = 1000) => Array.from({ length: count }, (_, i) => copy(from + i));

/** Store calls that wait: `delay(name, key)` answers the milliseconds, 'hang', or 0. */
function slowed(store, clock, delay) {
  const hung = [];
  const wait = (name, key) => {
    const ms = delay(name, key);
    if (ms === 'hang') {
      const gate = deferred();
      hung.push(gate);
      return gate.promise;
    }
    return ms ? new Promise((resolve) => clock.after(ms, resolve)) : Promise.resolve();
  };
  const view = {};
  for (const name of ['get', 'head', 'readBounded']) {
    view[name] = async (key, ...rest) => {
      await wait(name, key);
      return store[name](key, ...rest);
    };
  }
  return { view, release: () => hung.splice(0).forEach((gate) => gate.resolve()) };
}

async function setup({ delay = () => 0, ...options }) {
  const { clock, advance } = createFakeClock();
  const memory = createMemoryStore();
  const made = await makeSite(memory, path.join(ROOT, `state-${(dirs += 1)}`), options);
  const slow = slowed(memory, clock, (name, key) => delay(name, key));
  const spy = spied(slow.view);
  const inspector = new StorageInspector({ clock, storeOf: () => spy.store });
  const ask = (pages, request) => inspector.graph(requestOf(made.site, pages, request));
  return { ...made, clock, advance, inspector, ask, spy, release: slow.release };
}

/**
 * Waits, in real time, until the build has asked the store for a key that starts with `key`. A build reads its state
 * folder from the real disk first; the fake clock may only move on once that is over.
 */
async function reached(site, name, key = '') {
  const asked = () => site.spy.calls.some(([called, of]) => called === name && of.startsWith(key));
  while (!asked()) await new Promise((resolve) => setTimeout(resolve, 1));
  await settle();
}

/** Runs `work` under a real-time watchdog; hung calls are let go at the end. */
async function guarded(site, work) {
  const dog = watchdog(20_000);
  try {
    await Promise.race([work(), dog.fired]);
  } finally {
    dog.cancel();
    site.release();
    await settle();
  }
}

test('slow checks: presence stops at its share of the time, retention still runs, the answer is partial', async () => {
  const releases = [{ '/start': page('start', { bodyOf: 1, media: manyCopies(99) }) }];
  const site = await setup({ releases, delay: (name) => (name === 'head' ? 2000 : 0) });
  await guarded(site, async () => {
    const answered = site.ask(['start']);
    await reached(site, 'head');
    await site.advance(10_000);
    const { coverage } = storageGraphSchema.parse(await answered);
    assert.equal(coverage.presence.state, 'partial');
    assert.equal(coverage.presence.stoppedBy, 'phase-time');
    assert.equal(coverage.presence.completed, 32);
    assert.equal(coverage.presence.unchecked, 68);
    assert.equal(coverage.graph.state, 'complete');
    assert.equal(coverage.retention.live, 'covered');
  });
});

test('checks that hang: the answer comes at the deadline, the slot stays held, late results change nothing', async () => {
  const releases = [{ '/start': page('start', { bodyOf: 1, media: manyCopies(20) }) }];
  const earlier = { '/start': page('start', { bodyOf: 2 }) };
  const site = await setup({ releases: [earlier, ...releases], delay: (name) => (name === 'head' ? 'hang' : 0) });
  await guarded(site, async () => {
    const answered = site.ask(['start']);
    await reached(site, 'head');
    await site.advance(9_999);
    assert.equal(site.spy.count('head'), 8, 'never more calls at once than lanes');
    await site.advance(1);
    const answer = await answered;
    const before = JSON.stringify(answer);
    const { presence, retention } = answer.coverage;
    assert.equal(presence.started, 8);
    assert.equal(presence.inFlightAtAnswer, 8);
    assert.equal(presence.unchecked, 13);
    assert.equal(retention.history.stoppedBy, 'lanes-busy');
    assert.ok(
      answer.nodes.every((node) => node.presence !== 'missing'),
      'unchecked is not missing',
    );
    await assert.rejects(site.ask(['start']), (error) => error.code === 'INSPECT_BUSY' && error.details.draining);
    site.release();
    await settle();
    assert.equal(JSON.stringify(answer), before);
    assert.equal(site.spy.count('head'), 8, 'nothing starts after the answer');
    const again = site.ask(['start']);
    await settle();
    site.release();
    await site.advance(10_000);
    assert.equal((await again).cached, false, 'an answer cut by the deadline is never kept');
  });
});

test('records that hang: an answer without a graph, at the deadline', async () => {
  const releases = [{ '/start': page('start', { bodyOf: 1 }) }];
  for (const stuck of ['refs/live.json', 'site-releases/', 'content-releases/']) {
    const delay = (name, key) => (key.startsWith(stuck) ? 'hang' : 0);
    const site = await setup({ releases, delay });
    await guarded(site, async () => {
      const answered = site.ask(['start']);
      await reached(site, 'readBounded', stuck);
      await site.advance(10_000);
      const answer = storageGraphSchema.parse(await answered);
      assert.equal(answer.coverage.graph.state, 'incomplete', stuck);
      assert.equal(answer.coverage.graph.stoppedBy, 'time', stuck);
      assert.equal(answer.coverage.presence.state, 'partial', stuck);
      assert.deepEqual(answer.nodes, [], stuck);
      assert.equal(answer.release === null, stuck !== 'content-releases/', stuck);
    });
  }
});

test('one build per site, two per process', async () => {
  const releases = [{ '/start': page('start', { bodyOf: 1 }) }];
  const site = await setup({ releases, delay: () => 'hang' });
  await guarded(site, async () => {
    const first = site.ask(['start']);
    await assert.rejects(site.ask(['start']), { code: 'INSPECT_BUSY' });
    const second = site.inspector.graph(requestOf({ ...site.site, id: 'b' }, ['start']));
    const third = site.inspector.graph(requestOf({ ...site.site, id: 'c' }, ['start']));
    await assert.rejects(third, { code: 'INSPECT_BUSY' });
    await site.advance(10_000);
    await Promise.all([first, second]);
  });
});

test('the client goes away: the build stops at once and starts no further call', async () => {
  const releases = [{ '/start': page('start', { bodyOf: 1, media: manyCopies(200) }) }];
  const site = await setup({ releases, delay: (name) => (name === 'head' ? 100 : 0) });
  await guarded(site, async () => {
    const gone = new AbortController();
    const answered = site.ask(['start'], { signal: gone.signal });
    await reached(site, 'head');
    await site.advance(150);
    const started = site.spy.count('head');
    gone.abort();
    const { coverage } = await answered;
    assert.equal(coverage.presence.stoppedBy, 'client-gone');
    await site.advance(5000);
    assert.equal(site.spy.count('head'), started);
  });
});

test('counts: 300 checks, then the rest are unchecked; a huge page stops at the node limit', async () => {
  const site = await setup({ releases: [{ '/start': page('start', { bodyOf: 1, media: manyCopies(999) }) }] });
  const { coverage } = await site.ask(['start']);
  assert.equal(site.spy.count('head'), 300);
  assert.equal(coverage.presence.stoppedBy, 'checks');
  assert.equal(coverage.presence.unchecked, 700);
  const huge = await setup({ releases: [{ '/start': page('start', { bodyOf: 1, media: manyCopies(100_000) }) }] });
  const cut = await huge.ask(['start']);
  assert.equal(cut.coverage.graph.state, 'truncated');
  assert.equal(cut.coverage.graph.stoppedBy, 'graph-size');
  assert.equal(cut.nodes.length, 2000);
  assert.ok(
    cut.edges.every((edge) => cut.nodes.some((node) => node.id === edge.to)),
    'no line to nothing',
  );
});

test('output bytes and records: the answer stays within them and says so', async () => {
  const releases = Array.from({ length: 12 }, (_, i) => ({
    '/start': page('start', { bodyOf: 100 + i, media: manyCopies(50) }),
  }));
  const site = await setup({ releases });
  const small = await site.ask(['start'], { limits: { outputBytes: 4000 } });
  assert.equal(small.coverage.graph.stoppedBy, 'output-size');
  assert.equal(small.coverage.graph.state, 'truncated');
  assert.ok(JSON.stringify([small.nodes, small.edges]).length <= 4100);
  const few = await site.ask(['start'], { limits: { records: 10 } });
  assert.equal(few.coverage.graph.state, 'complete');
  assert.equal(few.coverage.retention.history.stoppedBy, 'records');
  assert.equal(few.coverage.retention.history.state, 'partial');
  assert.ok(few.coverage.retention.history.checkedTo.startsWith('sr_'));
});

test('kept answers: by the pages as asked, the release, the heads and the limits; refresh reads again; 30 seconds', async () => {
  const start = page('start', { bodyOf: 1 });
  const site = await setup({ releases: [{ '/start': start }, { '/start': start, '/b': page('b', { bodyOf: 2 }) }] });
  const ask = async (pages, request) => (await site.ask(pages, request)).cached;
  for (const pages of [['start'], ['/start'], ['start', '/start'], ['start', '/nowhere']]) {
    assert.equal(await ask(pages), false, pages.join());
    const again = await site.ask(pages);
    assert.equal(again.cached, true, pages.join());
    assert.equal(again.selectors.length, pages.length);
    assert.equal(again.request.used.checks, 0);
    assert.ok(again.budget.used.checks > 0, 'what the kept answer cost');
  }
  assert.equal(await ask(['start'], { at: SR(1) }), false);
  assert.equal(await ask(['start'], { diff: true }), false);
  assert.equal(await ask(['start'], { limits: { checks: 200 } }), false);
  assert.equal(await ask(['start'], { refresh: true }), false);
  assert.equal(await ask(['start']), true);
  await site.advance(30_001);
  assert.equal(await ask(['start']), false);
});
