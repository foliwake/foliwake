// Invariant: the whole answer, as UTF-8 JSON, fits the output limit of the request that gets it: complete or cut, with
// or without a comparison, fresh or kept, whatever its texts are and whatever hiding private values makes of them. What
// was given up is said, and a comparison is complete only beside a whole drawing.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { storageGraphSchema } from '../../dist/core/sites/storage-graph-schema.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { OPEN, copy, dataFile, makeSite, page, requestOf } from './graph-site.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'storage-graph-output-'));
after(() => rm(ROOT, { recursive: true, force: true }));
let dirs = 0;

const copies = (from, count) => Array.from({ length: count }, (_, i) => copy(from + i));
const WIDE = 'საქართველო 🏛️ "музей"\n';
const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`დოკუმენტი/${i}.csv`, dataFile(20, 'csv')]));

const pageOf = (bodyOf, media) => page('start', { bodyOf, title: WIDE.repeat(5), media, files });
const KEY = copy(20, 'csv');

/** What an answer can be made of. */
const SITES = {
  'little to say': [{ '/start': page('start', { bodyOf: 1 }) }],
  'a wide page, much of it new': [
    { '/start': pageOf(1, [KEY, ...copies(100, 60)]) },
    { '/start': pageOf(2, [KEY, ...copies(140, 60)]) },
  ],
  'a page that lost everything': [{ '/start': pageOf(1, [KEY, ...copies(100, 60)]) }, { '/start': pageOf(2, [KEY]) }],
  'a code release': (() => {
    const entries = { '/start': pageOf(1, [KEY, ...copies(100, 60)]) };
    return [entries, entries];
  })(),
};

/** Hiding makes a text longer here, as `<hidden>` does for a short word. */
const LONGER = {
  text: (value) => value.replaceAll('ა', '<hidden>'),
  name: (value) => value.replaceAll('ი', '<hidden>'),
};
const LIMITS = [3500, 4000, 6050, 9000, 16_000, 24_000, 40_000, 60_000, 4_194_304];

const bytesOf = (answer) => Buffer.byteLength(JSON.stringify(answer));

async function siteOf(releases) {
  const store = createMemoryStore();
  const { site } = await makeSite(store, path.join(ROOT, `state-${(dirs += 1)}`), { releases });
  const inspector = new StorageInspector({ storeOf: () => store });
  return (request, pages = ['start']) => inspector.graph(requestOf(site, pages, request));
}

function assertConsistent({ nodes, edges, diff, coverage }, what) {
  const { graph } = coverage;
  assert.deepEqual([graph.nodes, graph.edges], [nodes.length, edges.length], what);
  const drawn = new Set(nodes.map((node) => node.id));
  assert.ok(
    edges.every((edge) => drawn.has(edge.from) && drawn.has(edge.to)),
    `${what}: no line to nothing`,
  );
  if (diff === undefined) return;
  assert.equal(coverage.diff.state, diff.state, what);
  if (diff.state === 'complete') assert.equal(graph.state, 'complete', `${what}: a comparison of a whole drawing`);
  else assert.deepEqual([diff.nodes.added, diff.nodes.removed, diff.edges.added], [[], [], []], what);
}

test('every answer fits its limit, and says what it gave up', async () => {
  const seen = new Set();
  for (const [name, releases] of Object.entries(SITES)) {
    const ask = await siteOf(releases);
    for (const outputBytes of LIMITS) {
      for (const diff of [false, true]) {
        for (const disclosure of [OPEN, LONGER]) {
          for (const kept of [false, true]) {
            const what = `${name}, ${outputBytes} bytes, ${diff ? 'compared' : 'alone'}${kept ? ', kept' : ''}`;
            const answer = storageGraphSchema.parse(await ask({ diff, disclosure, limits: { outputBytes } }));
            if (kept) assert.equal(answer.cached, true, what);
            assert.ok(bytesOf(answer) <= outputBytes, `${what}: ${bytesOf(answer)} bytes`);
            assertConsistent(answer, what);
            seen.add(`graph ${answer.coverage.graph.state}, comparison ${answer.coverage.diff.state}`);
          }
        }
      }
    }
  }
  const outcomes = [
    'graph complete, comparison complete',
    'graph complete, comparison incomplete',
    'graph truncated, comparison incomplete',
    'graph truncated, comparison not-requested',
  ];
  for (const outcome of outcomes) assert.ok(seen.has(outcome), `the table reaches: ${outcome}`);
});

test('a limit too small for any answer is refused before anything is read', async () => {
  const ask = await siteOf(SITES['little to say']);
  const refused = { code: 'INSPECT_LIMIT', details: { limit: 'outputBytes' } };
  await assert.rejects(ask({ limits: { outputBytes: 3000 } }), refused);
  const many = Array.from({ length: 50 }, (_, i) => `/${'x'.repeat(60)}/${i}`);
  await assert.rejects(ask({ limits: { outputBytes: 8000 } }, many), refused);
  const answer = await ask({ limits: { outputBytes: 16_000 } }, many);
  assert.ok(bytesOf(answer) <= 16_000);
});

test('a file with very many names is one node that says how many', async () => {
  const names = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`data/${i}.csv`, dataFile(20, 'csv')]));
  const ask = await siteOf([{ '/start': page('start', { bodyOf: 1, media: [KEY], files: names }) }]);
  const node = (await ask()).nodes.find((one) => one.key === KEY);
  assert.deepEqual([node.names.length, node.nameCount], [16, 5000]);
});

// Invariant: a complete comparison gives every node and line it lists as removed. What does not fit is no part of one.
test('removed nodes and lines are all there, or the comparison is not complete', async () => {
  const five = ['a', 'b', 'c', 'd', 'e'];
  const of = (media, from) =>
    Object.fromEntries(five.map((id, i) => [`/${id}`, page(id, { bodyOf: from + i, title: id, media })]));
  const ask = await siteOf([of(copies(100, 450), 1), of([], 11)]);
  for (const outputBytes of [4_194_304, 900_000, 100_000]) {
    const { diff } = await ask({ diff: true, limits: { outputBytes } }, five);
    const what = `${outputBytes} bytes, ${diff.state}`;
    assert.deepEqual(
      diff.baseNodes.map((node) => node.id),
      diff.nodes.removed,
      what,
    );
    assert.equal(diff.baseEdges.length, diff.edges.removed.length, what);
    assert.equal(diff.state, outputBytes === 4_194_304 ? 'complete' : 'incomplete', what);
  }
  const { diff } = await ask({ diff: true }, five);
  assert.equal(diff.edges.removed.length, 5 * 450 + 5 + 5, 'every copy, body and record of five pages');
});
