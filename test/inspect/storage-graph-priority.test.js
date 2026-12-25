// Invariant: the selected version comes first. Whatever happens to the version before (it fails, hangs or cannot be
// used), and wherever, costs the comparison only: the graph, its checks and "kept by" are as without it. And a call
// that hangs, to the store or to the local file system, keeps the site's place until it settles. On a fake clock.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { ReleaseGraph } from '../../dist/inspect/graph-build.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createFakeClock, deferred, settle, watchdog } from '../helpers/fake-clock.js';
import { SR, copy, makeSite, nodeOf, page, requestOf } from './graph-site.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'storage-graph-priority-'));
after(() => rm(ROOT, { recursive: true, force: true }));
let dirs = 0;

const media = Array.from({ length: 12 }, (_, i) => copy(100 + i));
const RELEASES = [
  { '/old': page('start', { bodyOf: 1 }), '/gone': page('gone', { bodyOf: 3 }) },
  { '/start': page('start', { bodyOf: 2, media }) },
];

async function siteWith({ releases = RELEASES, behave = {} } = {}) {
  const { clock, advance } = createFakeClock();
  const store = createMemoryStore();
  const dir = path.join(ROOT, `state-${(dirs += 1)}`);
  const made = await makeSite(store, dir, { releases });
  const calls = [];
  const readBounded = async (key, ...rest) => {
    calls.push(key);
    const act = Object.entries(behave).find(([start]) => key.startsWith(start))?.[1];
    return (await act?.()) ?? store.readBounded(key, ...rest);
  };
  const inspector = new StorageInspector({ clock, storeOf: () => ({ ...store, readBounded }) });
  const ask = (pages, request) => inspector.graph(requestOf(made.site, pages, request));
  return { ...made, dir, calls, clock, advance, ask };
}

/** Runs `work` under a real-time watchdog. */
async function guarded(work) {
  const dog = watchdog(20_000);
  try {
    return await Promise.race([work(), dog.fired]);
  } finally {
    dog.cancel();
  }
}

/** Waits, in real time, until `check` holds; the local file is read by the real disk. */
async function until(check) {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 1));
  await settle();
}

const parentRecord = `site-releases/${SR(1)}.json`;
const contentsOf = async () => (await siteWith()).contents;
const parentContent = `content-releases/${(await contentsOf())[0]}.json`;

/** A call that never answers until release(). */
function hanging() {
  const gate = deferred();
  return { act: () => gate.promise, release: () => gate.resolve(undefined), hangs: true };
}
const answering = (act) => ({ act, release: () => {}, hangs: false });
const FAILURES = {
  'its site release hangs': () => ({ key: parentRecord, ...hanging() }),
  'its content hangs': () => ({ key: parentContent, ...hanging() }),
  'its site release fails': () => ({
    key: parentRecord,
    ...answering(() => Promise.reject(new StoreError('unavailable', '503'))),
  }),
  'its content fails': () => ({
    key: parentContent,
    ...answering(() => Promise.reject(new StoreError('unavailable', '503'))),
  }),
  'its site release is missing': () => ({ key: parentRecord, ...answering(async () => ({ status: 'missing' })) }),
  'its content is missing': () => ({ key: parentContent, ...answering(async () => ({ status: 'missing' })) }),
};

/** What an answer says beside the comparison, the history behind it and what only time decides. */
function selectedPart({ nodes, edges, selectors, release, coverage }) {
  const { graph, presence, retention } = coverage;
  const { live, preview, operations } = retention;
  const kept = nodes.map(({ referencedBy: _of, ...node }) => node);
  return { nodes: kept, edges, selectors, release, graph, presence, live, preview, operations };
}

describe('the version before', () => {
  for (const [what, failure] of Object.entries(FAILURES)) {
    test(what, async () => {
      const alone = selectedPart(await (await siteWith()).ask(['start']));
      const { key, act, release, hangs } = failure();
      let calls = 0;
      // Only the comparison meets it: the scan of earlier versions that follows finds the store well again.
      const once = () => ((calls += 1) === 1 ? act() : undefined);
      const site = await siteWith({ behave: { [key]: once } });
      try {
        await guarded(async () => {
          const asked = site.ask(['start'], { diff: true });
          await until(() => site.calls.includes(key));
          if (hangs) await site.advance(3000);
          const answer = await asked;
          assert.deepEqual(selectedPart(answer), alone);
          assert.equal(answer.diff.state, 'unavailable');
          assert.equal(answer.diff.base, SR(1), 'there is one; it could not be read');
          assert.ok(site.clock.now() < 10_000, 'long before the deadline');
        });
      } finally {
        release();
        await settle();
      }
    });
  }

  test('a path only it can name stays unknown while it cannot be read, and is found once it can', async () => {
    const failing = { [parentContent]: () => Promise.reject(new StoreError('unavailable', '503')) };
    const [away, back] = [await siteWith({ behave: failing }), await siteWith()];
    const unread = await away.ask(['/old', 'start'], { diff: true });
    assert.deepEqual(unread.selectors[0], { given: { path: '/old' }, pageId: null, status: 'unknown' });
    const read = await back.ask(['/old', '/gone'], { diff: true });
    assert.deepEqual(
      read.selectors.map(({ pageId, status }) => [pageId, status]),
      [
        ['start', 'resolved'],
        ['gone', 'not-in-release'],
      ],
    );
    assert.equal(nodeOf(read, 'page:gone').path, '/gone', 'named by the version before');
    assert.equal(nodeOf(read, `object:${media[0]}`).presence, 'present', 'and drawn as if asked by its new path');
  });

  test('the same content, but the drawing was cut: no comparison', async () => {
    const entries = { '/start': page('start', { bodyOf: 2, media }) };
    const site = await siteWith({ releases: [entries, entries] });
    const cut = await site.ask(['start'], { diff: true, limits: { nodes: 5 } });
    assert.deepEqual([cut.coverage.graph.state, cut.diff.state], ['truncated', 'incomplete']);
    const whole = await site.ask(['start'], { diff: true });
    assert.deepEqual([whole.coverage.graph.state, whole.diff.state], ['complete', 'complete']);
  });
});

test('a graph that is being drawn further is not whole until that is done', async () => {
  const drawing = deferred();
  const slow = { expands: ['page'], expand: (node) => (node.id === 'page:later' ? drawing.promise : undefined) };
  const meter = { stoppedBy: null, step: async () => true };
  const graph = new ReleaseGraph({}, meter, { take: () => true, unusable() {} }, [slow]);
  const seed = (id) => ({ id: `page:${id}`, kind: 'page', entry: {}, problems: new Set() });
  await graph.expand([seed('first')]);
  assert.equal(graph.complete, true);
  const further = graph.expand([seed('later')]);
  await settle();
  assert.equal(graph.complete, false, 'an answer taken now holds a part of it');
  drawing.resolve();
  await further;
  assert.equal(graph.complete, true);
});

test('a version before that takes long to go through costs its share of the time only', async () => {
  const wide = Object.fromEntries(Array.from({ length: 30_000 }, (_, i) => [`/p${i}`, page(`p${i}`, { bodyOf: 9 })]));
  const store = createMemoryStore();
  const releases = [{ ...wide, '/start': page('start', { bodyOf: 1 }) }, RELEASES[1]];
  const { site } = await makeSite(store, path.join(ROOT, `state-${(dirs += 1)}`), { releases });
  // Every turn of the event loop while the version before is walked takes 50 ms of this clock.
  let [now, walking, checkedAt] = [0, false, null];
  let timers = [];
  const after = (ms, run) => {
    const timer = { at: now + ms, run };
    timers.push(timer);
    return () => (timers = timers.filter((one) => one !== timer));
  };
  const turn = () => {
    if (!walking) return;
    now += 50;
    for (const { run } of timers.filter((timer) => timer.at <= now)) run();
    setImmediate(turn);
  };
  const readBounded = async (key, ...rest) => {
    const read = await store.readBounded(key, ...rest);
    if (read.body?.length > 1_000_000) {
      walking = checkedAt === null;
      setImmediate(turn);
    }
    return read;
  };
  const head = (key) => {
    checkedAt ??= now;
    walking = false;
    return store.head(key);
  };
  const clock = { now: () => now, after };
  const inspector = new StorageInspector({ clock, storeOf: () => ({ ...store, readBounded, head }) });
  const answer = await guarded(() => inspector.graph(requestOf(site, ['start'], { diff: true })));
  assert.ok(checkedAt >= 3000 && checkedAt <= 3500, `the checks began at ${checkedAt} ms, the share ends at 3000`);
  assert.equal(answer.diff.state, 'incomplete');
  assert.equal(answer.coverage.graph.state, 'complete');
  assert.equal(answer.coverage.presence.state, 'complete');
});

describe('a local file that hangs holds the place of the site', () => {
  const ends = {
    'the deadline': (site) => site.advance(10_000),
    'the client leaves': (_site, gone) => gone.abort(),
  };
  for (const [what, end] of Object.entries(ends)) {
    test(what, async () => {
      const site = await siteWith();
      const file = path.join(site.dir, 'site-binding.json');
      const record = await readFile(file);
      await rm(file);
      execFileSync('mkfifo', [file]); // opening it waits until someone writes: a file system that does not answer
      const letGo = async () => {
        const writer = await open(file, 'r+');
        await writer.write(record);
        await writer.close();
      };
      await guarded(async () => {
        const gone = new AbortController();
        const asked = site.ask(['start'], { signal: gone.signal });
        await until(() => site.calls.includes('site.json') && site.calls.includes('refs/live.json'));
        await end(site, gone);
        const answer = await asked;
        assert.equal(answer.coverage.graph.state, 'incomplete');
        await settle();
        const second = site.ask(['start']).catch((error) => [error.code, error.details?.draining]);
        const admitted = new Promise((resolve) => setTimeout(resolve, 300, 'admitted: a second read of it began'));
        assert.deepEqual(await Promise.race([second, admitted]), ['INSPECT_BUSY', true]);
        assert.equal(site.calls.length, 2, 'both store reads had settled');
      }).finally(letGo);
      await rm(file, { force: true });
      await writeFile(file, record);
      const again = await guarded(async () => {
        for (;;) {
          try {
            return await site.ask(['start']);
          } catch (error) {
            if (error.code !== 'INSPECT_BUSY') throw error;
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        }
      });
      assert.equal(again.coverage.graph.state, 'complete', 'once it settled, the site can be asked again');
    });
  }
});
