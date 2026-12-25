// Invariant: work over what a record holds is linear, and can stop anywhere. Every shape that makes one entry large, on
// every path that walks entries: the pages asked for, the version before, pages nobody asked for and earlier versions.
// The event loop must stay free, so the deadline and a client that left end the build inside one entry.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { entryDigest } from '@foliwake/versioned-repository/foliwake-records';

import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { HEX, SHA, copy, dataFile, makeSite, page, requestOf } from './graph-site.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'storage-graph-work-'));
after(() => rm(ROOT, { recursive: true, force: true }));
let dirs = 0;

const SAME = dataFile(20, 'csv');
const KEY = copy(20, 'csv');
const list = (count, of) => Array.from({ length: count }, (_, i) => of(i));
const named = (count, of) => Object.fromEntries(list(count, (i) => [`data/${i}.csv`, of(i)]));
const companion = (i) => ({ name: `data/${i}.zip`, ...dataFile(21, 'zip') });

/** One large page per shape: what a page may hold many of. */
const SHAPES = {
  'names of one file': (n) => ({ files: named(n, () => SAME), media: [KEY] }),
  'names of one file that is not listed': (n) => ({ files: named(n, () => SAME) }),
  'companions of one file': (n) => ({
    files: { 'data/a.csv': { ...SAME, companions: list(n, companion) } },
    media: [KEY, copy(21, 'zip')],
  }),
  'one key listed again and again, with as many names': (n) => ({
    files: named(n / 2, () => SAME),
    media: list(n / 2, () => KEY),
  }),
  'keys no grammar allows': (n) => ({ media: list(n, (i) => `private/${i}`) }),
  'copies of its own': (n) => ({ media: list(n, (i) => copy(1000 + i)) }),
};

const SMALL = { '/start': page('start', { bodyOf: 1 }) };
const bigPage = (id, shape, count) => page(id, { bodyOf: 2, ...SHAPES[shape](count) });

/** Where the large page stands, and the request that walks it. */
const PLACES = {
  'the page asked for': (big) => ({ releases: [{ '/start': big('start') }], request: {} }),
  'the version before': (big) => ({ releases: [{ '/start': big('start') }, SMALL], request: { diff: true } }),
  'a page nobody asked for': (big) => ({ releases: [{ ...SMALL, '/big': big('big') }], request: {} }),
  'an earlier version': (big) => ({ releases: [{ '/big': big('big') }, SMALL], request: {} }),
};

/** `onContent`: called when a content release was read, before the walk over it. */
async function siteOf({ clock, onContent = () => {}, ...options }) {
  const store = createMemoryStore();
  const made = await makeSite(store, path.join(ROOT, `state-${(dirs += 1)}`), options);
  const readBounded = async (key, ...rest) => {
    const read = await store.readBounded(key, ...rest);
    if (key.startsWith('content-releases/')) onContent();
    return read;
  };
  const inspector = new StorageInspector({ ...(clock ? { clock } : {}), storeOf: () => ({ ...store, readBounded }) });
  return { ...made, ask: (request) => inspector.graph(requestOf(made.site, ['start'], request)) };
}

/** The longest time `work` kept the event loop, in milliseconds. */
async function longestBlock(work) {
  let longest = 0;
  let last = performance.now();
  let done = false;
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    if (!done) setImmediate(tick);
  };
  setImmediate(tick);
  const result = await work();
  done = true;
  return { longest, result };
}

/** Parsing the largest of these records takes well under a tenth of this; a quadratic walk many times as long. */
const FREE_WITHIN_MS = 1000;
const LARGE = 60_000;

describe('one large entry never holds the event loop', () => {
  for (const [place, siteFor] of Object.entries(PLACES)) {
    test(place, { timeout: 240_000 }, async () => {
      for (const shape of Object.keys(SHAPES)) {
        const { releases, request } = siteFor((id) => bigPage(id, shape, LARGE));
        const site = await siteOf({ releases });
        const { longest, result } = await longestBlock(() => site.ask({ ...request, limits: { timeMs: 60_000 } }));
        assert.ok(longest < FREE_WITHIN_MS, `${shape}: held the event loop for ${Math.round(longest)} ms`);
        assert.equal(result.coverage.retention.history.stoppedBy, null, shape);
      }
    });
  }
});

describe('a stop is seen inside one entry, also in the work before anything of it is drawn', () => {
  const stops = {
    'the client leaves': () => {
      const gone = new AbortController();
      return { request: { signal: gone.signal }, stop: () => gone.abort(), reason: 'client-gone' };
    },
    'the deadline passes': () => {
      let late = 0;
      const clock = { now: () => late, after: () => () => {} }; // no timer: only the meter can see it
      return { clock, request: {}, stop: () => (late = 60_000), reason: 'time' };
    },
  };
  for (const [name, stopOf] of Object.entries(stops)) {
    test(name, { timeout: 60_000 }, async () => {
      for (const shape of Object.keys(SHAPES)) {
        const { clock, request, stop, reason } = stopOf();
        let readAt = Infinity;
        const onContent = () => {
          readAt = performance.now();
          setImmediate(stop); // it can run only when the walk lets go of the event loop
        };
        const releases = [{ '/start': bigPage('start', shape, LARGE) }];
        const site = await siteOf({ clock, onContent, releases });
        const answer = await site.ask({ ...request, limits: { nodes: 20_000, edges: 50_000 } });
        const took = performance.now() - readAt;
        assert.equal(answer.coverage.graph.stoppedBy, reason, shape);
        assert.equal(answer.nodes[0]?.id, 'page:start', `${shape}: it had begun`);
        assert.ok(took >= 0 && took < FREE_WITHIN_MS, `${shape}: answered ${Math.round(took)} ms after the read`);
      }
    });
  }
});

describe('the walks themselves', async () => {
  const { publicObjects } = await import('../../dist/inspect/entry-objects.js');
  const { renderingOf } = await import('../../dist/inspect/entry-rendering.js');

  const unitsOf = (parts) => {
    let units = 0;
    for (const _part of parts) units += 1;
    return units;
  };

  test('twice the record is at most twice the units', () => {
    for (const shape of Object.keys(SHAPES)) {
      const [one, two] = [2000, 4000].map((n) => unitsOf(publicObjects(bigPage('big', shape, n), 'live')));
      assert.ok(one >= 1000, `${shape}: ${one} units say how much was walked`);
      assert.ok(two <= one * 2.1, `${shape}: ${one} units, then ${two}`);
    }
  });

  function drained(steps) {
    let units = 0;
    for (;;) {
      const next = steps.next();
      if (next.done) return { value: next.value, units };
      units += 1;
    }
  }

  test('the metered rendering digest is the digest of the publisher', () => {
    const odd = page('odd', { bodyOf: 3, title: 'é "q" \u2028 \ud800', files: named(3, () => SAME), uses: 4 });
    odd.metadata = { ...odd.metadata, fields: { b: ['1', '2'], a: '', 10: 'x', 9: 'y' }, blocks: {}, lang: 'en' };
    for (const entry of [page('a', { bodyOf: 1 }), odd, bigPage('big', 'companions of one file', 50)]) {
      const { value, units } = drained(renderingOf(entry, 2));
      assert.equal(value, entryDigest(entry, 2));
      assert.ok(units > 10);
    }
    let deep = 'end';
    for (let i = 0; i < 5000; i += 1) deep = [deep];
    const { units } = drained(renderingOf({ ...page('deep', { bodyOf: 1 }), metadata: { deep } }, 2));
    assert.ok(units > 10_000, 'depth is no recursion');
  });

  test('a value no record may hold has no digest', () => {
    const entry = { ...page('a', { bodyOf: 1 }), metadata: { title: 'a', share: 0.5 }, source_digest: SHA(HEX.length) };
    assert.equal(drained(renderingOf(entry, 2)).value, null);
  });
});
