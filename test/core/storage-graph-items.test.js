// `sites.storageGraph` of a real site with a media catalog: what a publication bound is what the graph draws; what the
// catalog says now is told only to who may read it, and a catalog that cannot be read costs the graph nothing; the
// released `foliwake inspect page` prints such an answer.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';

import { accessTestHooks } from '../../dist/core/media/access.js';
import { itemsNow } from '../../dist/core/media/items-now.js';
import { ciGrantOf } from '../../dist/http/ci-keys.js';
import { SITE, graphItemsSite } from './graph-items-site.js';
import { grantOf } from './media-site.js';

const CLI = new URL('../../node_modules/@foliwake/cli/dist/render/storage-graph.js', import.meta.url);
const { storageGraphLines } = await import(CLI.href);

let t;
before(async () => (t = await graphItemsSite()), { timeout: 240_000 });
after(() => t?.close());
afterEach(() => (accessTestHooks.refuses = undefined));

const ask = (request = {}) => {
  const pages = ['home', 'boats'].map((id) => ({ id }));
  return t.as(grantOf('admin')).sites.storageGraph({ site: SITE, pages, ...request });
};
const itemsOf = ({ nodes }) => nodes.filter(({ kind }) => kind === 'item');
const nowOf = (graph) => Object.fromEntries(itemsOf(graph).map(({ id, item }) => [id, item.now]));

test('live binds two versions of one picture; path and title of today stand apart', async () => {
  const { harbour, dunes } = t.items;
  const graph = await ask({ diff: true });
  assert.equal(graph.coverage.graph.state, 'complete');
  assert.equal(graph.coverage.graph.problems, 0);
  const bound = (item, n) => graph.edges.filter(({ to }) => to === `item:${item.id}@${n}`).map(({ from }) => from);
  assert.deepEqual(bound(harbour, 1), ['entry:boats']);
  assert.deepEqual(bound(harbour, 2), ['entry:home']);
  assert.deepEqual(bound(dunes, 1), ['entry:boats']);
  const now = { title: 'The harbour', path: 'museum/old-harbour', version: 2 };
  assert.deepEqual(nowOf(graph)[`item:${harbour.id}@1`], now);
  for (const { names } of itemsOf(graph)) assert.match(names[0], /^asset:museum\/(harbour|dunes)$/, 'as written');
  const originals = graph.nodes.filter(({ roles }) => roles?.includes('original'));
  assert.equal(originals.length, 3);
  for (const node of originals) {
    assert.equal(node.presence, 'present');
    assert.ok(node.referencedBy.counts.live >= 1);
  }
  const changed = graph.diff.nodes.changed.find(({ id }) => id === 'entry:home');
  assert.ok(changed.fields.includes('assets'));
  assert.ok(graph.diff.nodes.added.includes(`item:${harbour.id}@2`));
});

test('an item the caller may not read: what was bound stays, what it is now is not told', async () => {
  accessTestHooks.refuses = ({ path }) => path.startsWith('museum/old');
  const graph = await ask();
  const now = nowOf(graph);
  assert.equal(now[`item:${t.items.harbour.id}@2`], undefined);
  assert.equal(now[`item:${t.items.dunes.id}@1`].path, 'museum/dunes');
  assert.doesNotMatch(JSON.stringify(graph), /old-harbour/);
});

test('a caller without the right to read the catalog: it is not opened', async () => {
  const [site] = await t.runtime.sites();
  const reads = { get: () => assert.fail('the catalog was read') };
  const ctx = { runtime: t.runtime, grant: ciGrantOf({ id: 'k1', org: 'default', sites: [SITE] }) };
  const answer = await itemsNow(ctx, site, [t.items.dunes.id], { reads, withinMs: 1000 });
  assert.deepEqual([answer.state, answer.items.size], ['not-allowed', 0]);
});

test('the released CLI prints it: a missing original is counted, and nothing is undefined', async () => {
  const graph = await ask({ diff: true });
  const missing = graph.nodes.map((node) =>
    node.roles?.includes('original') ? { ...node, presence: 'missing', problems: [{ code: 'OBJECT_MISSING' }] } : node,
  );
  const presence = { ...graph.coverage.presence, missing: 3 };
  const damaged = { ...graph, nodes: missing, coverage: { ...graph.coverage, presence } };
  for (const answer of [graph, damaged]) assert.doesNotMatch(storageGraphLines(answer).join('\n'), /undefined|NaN/);
  const text = storageGraphLines(damaged).join('\n');
  assert.match(text, /uses record +present/);
  assert.match(text, /3 missing/);
  assert.match(text, new RegExp(`\\+ item:${t.items.harbour.id}@2`));
});

test('a catalog that cannot be read: the graph answers, and says so', async () => {
  t.damage('catalog/v1/epoch.json');
  const graph = await ask({ refresh: true });
  assert.deepEqual(graph.coverage.catalog, { state: 'unread' });
  assert.equal(graph.coverage.graph.state, 'complete');
  assert.equal(itemsOf(graph).length, 3);
  for (const now of Object.values(nowOf(graph))) assert.equal(now, undefined);
});
