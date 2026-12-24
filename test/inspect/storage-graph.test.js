// The storage graph of a few pages (src/inspect/storage-graph.ts), over releases written by hand in a memory store:
// what is drawn, selectors, moved and removed pages, the comparison with the release before, presence, and why each
// object is kept. Every answer is checked against the public schema, and its presence counts must reconcile.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { storageGraphSchema } from '../../dist/core/sites/storage-graph-schema.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import {
  HEX,
  SR,
  body,
  copy,
  dataFile,
  makeSite,
  nodeOf,
  objectOf,
  page,
  requestOf,
  spied,
  usesKey,
} from './graph-site.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'storage-graph-'));
after(() => rm(ROOT, { recursive: true, force: true }));
let dirs = 0;

/** A site in memory, and its graph for some pages. */
async function siteWith(options) {
  const store = createMemoryStore();
  const made = await makeSite(store, path.join(ROOT, `state-${(dirs += 1)}`), options);
  const spy = spied(store);
  const inspector = new StorageInspector({ storeOf: () => options.wrap?.(spy.store) ?? spy.store });
  const graph = async (pages, request) => checked(await inspector.graph(requestOf(made.site, pages, request)));
  return { ...made, store, spy, graph, inspector };
}

/** The answer passes the public schema and its counts reconcile. */
function checked(answer) {
  storageGraphSchema.parse(answer);
  const p = answer.coverage.presence;
  assert.equal(p.checkable, p.completed + p.failed + p.unsupported + p.inFlightAtAnswer + p.unchecked);
  assert.equal(p.started, p.completed + p.failed + p.inFlightAtAnswer);
  assert.equal(p.completed, p.present + p.missing);
  assert.equal(answer.coverage.graph.nodes, answer.nodes.length);
  assert.equal(answer.coverage.graph.edges, answer.edges.length);
  return answer;
}

const START = page('start', { bodyOf: 1, media: [copy(10), copy(11)], title: 'Start' });
const MAPS = page('maps', { bodyOf: 2, media: [copy(11), copy(12)], title: 'Maps' });
const OTHER = page('other', { bodyOf: 1, media: [copy(10)] });

test('two pages: each stored object is one node, with a line from every page that uses it', async () => {
  const site = await siteWith({ releases: [{ '/start': START, '/maps': MAPS }], missing: [copy(12)] });
  const answer = await site.graph(['/start', 'maps']);
  const shared = answer.edges.filter((edge) => edge.to === `object:${copy(11)}`);
  assert.deepEqual(shared.map((edge) => edge.from).sort(), ['entry:maps', 'entry:start']);
  assert.equal(answer.nodes.filter((node) => node.key === copy(11)).length, 1);
  assert.deepEqual(
    answer.selectors.map(({ pageId, status }) => [pageId, status]),
    [
      ['start', 'resolved'],
      ['maps', 'resolved'],
    ],
  );
  assert.equal(objectOf(answer, copy(12)).presence, 'missing');
  assert.deepEqual(objectOf(answer, copy(12)).problems, [{ code: 'OBJECT_MISSING' }]);
  assert.equal(objectOf(answer, copy(10)).presence, 'present');
  assert.ok(objectOf(answer, copy(10)).size > 0);
  assert.equal(answer.coverage.graph.problems, 1);
  assert.equal(answer.coverage.graph.state, 'complete');
  assert.equal(answer.coverage.presence.checkable, 5);
  assert.equal(answer.release.siteRelease, SR(1));
  assert.equal(answer.release.committedAt, '2026-01-02T00:00:00.000Z');
});

test('metadata only: records are read by allowlisted keys, objects only headed, nothing written', async () => {
  const site = await siteWith({ releases: [{ '/start': START, '/maps': MAPS }] });
  await site.graph(['start', 'maps'], { diff: true });
  const read = site.spy.calls.filter(([name]) => name !== 'head').map(([, key]) => key);
  assert.ok(
    read.every((key) => /^(site\.json|refs\/|site-releases\/|content-releases\/)/.test(key)),
    read.join(' '),
  );
  assert.equal(
    read.filter((key) => key.startsWith('content-releases/')).length,
    1,
    'read once, not again for the scan',
  );
  assert.equal(site.spy.count('head'), 5);
});

test('data files, companions, reference images and uses records have their roles, names and lines', async () => {
  const companions = [{ name: 'data/a.zip', ...dataFile(21, 'zip') }];
  const files = { 'data/a.geojson': dataFile(20, 'geojson', { companions }) };
  const media = [copy(20, 'geojson'), copy(21, 'zip'), copy(22, 'svg'), copy(23)];
  const entry = page('data', { bodyOf: 1, media, files, uses: 30 });
  const answer = await (await siteWith({ releases: [{ '/data': entry }] })).graph(['data']);
  const roles = (key) => objectOf(answer, key).roles;
  assert.deepEqual(roles(copy(20, 'geojson')), ['data-file']);
  assert.deepEqual(objectOf(answer, copy(20, 'geojson')).names, ['data/a.geojson']);
  assert.deepEqual(roles(copy(21, 'zip')), ['companion']);
  assert.deepEqual(roles(copy(22, 'svg')), ['reference-image']);
  assert.deepEqual(roles(copy(23)), ['image-copy']);
  const companionLine = answer.edges.find((edge) => edge.kind === 'companion');
  assert.equal(companionLine.from, `object:${copy(20, 'geojson')}`);
  assert.equal(companionLine.to, `object:${copy(21, 'zip')}`);
  const uses = objectOf(answer, usesKey(30));
  assert.equal(uses.presence, 'present');
  assert.equal(uses.presenceBy, 'read');
  assert.equal(answer.coverage.presence.checkable, 5, 'a private record is read, not counted as a check');
});

test('a file fact without a listed key, and keys no grammar allows: problems of the record, never checked', async () => {
  const inconsistent = page('a', { bodyOf: 1, files: { 'a.csv': dataFile(20, 'csv') } });
  const invalid = page('b', { bodyOf: 2, media: ['private/x.png', '../secret', `preview/${copy(3)}`, copy(9)] });
  const site = await siteWith({ releases: [{ '/a': inconsistent, '/b': invalid }] });
  const answer = await site.graph(['a', 'b']);
  assert.deepEqual(nodeOf(answer, 'entry:a').problems, [{ code: 'RECORD_INCONSISTENT' }]);
  assert.deepEqual(nodeOf(answer, 'entry:b').problems, [{ code: 'RECORD_INVALID' }]);
  const headed = site.spy.calls.filter(([name]) => name === 'head').map(([, key]) => key);
  assert.deepEqual(headed.sort(), [body(1), body(2), copy(9)].sort());
});

test('selectors: the same page twice, an unknown path, an unknown ID', async () => {
  const site = await siteWith({ releases: [{ '/start': START }] });
  const answer = await site.graph(['/start', 'start', '/nowhere', 'gone']);
  assert.deepEqual(
    answer.selectors.map(({ pageId, status }) => [pageId, status]),
    [
      ['start', 'resolved'],
      ['start', 'resolved'],
      [null, 'unresolved'],
      ['gone', 'not-in-release'],
    ],
  );
  assert.equal(answer.nodes.filter((node) => node.kind === 'page').length, 2);
  const gone = nodeOf(answer, 'page:gone');
  assert.equal(gone.inRelease, false);
  assert.deepEqual(gone.problems, [{ code: 'PAGE_NOT_IN_RELEASE' }]);
});

test('comparison: changed page, added and removed objects; unchanged ones are not listed', async () => {
  const before = page('start', { bodyOf: 5, media: [copy(10), copy(13)], title: 'Start' });
  const site = await siteWith({ releases: [{ '/start': before }, { '/start': START }] });
  const { diff, history } = await site.graph(['start'], { diff: true });
  assert.equal(history.parent, SR(1));
  assert.equal(diff.state, 'complete');
  assert.equal(diff.base, SR(1));
  assert.deepEqual(diff.nodes.changed, [{ id: 'entry:start', fields: ['rendering', 'source'] }]);
  const contents = site.contents.map((id) => `object:content-releases/${id}.json`);
  const added = [contents[1], `object:${body(1)}`, `object:${copy(11)}`];
  assert.deepEqual(diff.nodes.added.sort(), added.sort());
  const removed = [contents[0], `object:${body(5)}`, `object:${copy(13)}`];
  assert.deepEqual(diff.nodes.removed.sort(), removed.sort());
  assert.deepEqual(diff.baseNodes.map((node) => node.id).sort(), removed);
  assert.ok(
    diff.baseNodes.every((node) => node.presence !== 'missing'),
    'an unchecked object is not missing',
  );
  assert.equal(diff.baseEdges.length, 3);
});

test('a moved page is one page: by its new path, and by its old one', async () => {
  const site = await siteWith({ releases: [{ '/old': START }, { '/new': START }] });
  for (const asked of ['/new', '/old']) {
    const answer = await site.graph([asked], { diff: true });
    assert.equal(nodeOf(answer, 'page:start').path, '/new', asked);
    assert.deepEqual(answer.diff.nodes.changed, [{ id: 'page:start', fields: ['path'] }], asked);
  }
});

test('a page the release no longer has: inRelease changed, and its objects are removed', async () => {
  const site = await siteWith({ releases: [{ '/start': START, '/maps': MAPS }, { '/maps': MAPS }] });
  const answer = await site.graph(['/start'], { diff: true });
  assert.equal(answer.selectors[0].status, 'not-in-release');
  const node = nodeOf(answer, 'page:start');
  assert.equal(node.inRelease, false);
  assert.equal(node.label, 'Start', 'named by the release before');
  assert.deepEqual(answer.diff.nodes.changed, [{ id: 'page:start', fields: ['inRelease'] }]);
  assert.ok(answer.diff.nodes.removed.includes(`object:${body(1)}`));
});

test('a code release holds the same content: nothing changed, and nothing more is read or checked', async () => {
  const entries = { '/start': START };
  const site = await siteWith({ releases: [entries, entries] });
  const answer = await site.graph(['start'], { diff: true });
  assert.equal(answer.release.kind, 'code_release');
  assert.equal(answer.diff.state, 'complete');
  assert.deepEqual(answer.diff.nodes, { added: [], removed: [], changed: [] });
  assert.equal(site.spy.calls.filter(([, key]) => key.startsWith('content-releases/')).length, 1);
  assert.equal(site.spy.count('head'), 3);
});

test('the first release and an unreadable release before: the comparison is unavailable, never a false change', async () => {
  const site = await siteWith({ releases: [{ '/start': START }, { '/start': MAPS }] });
  const first = await site.graph(['start'], { at: SR(1), diff: true });
  assert.equal(first.diff.state, 'unavailable');
  assert.equal(first.diff.base, null);
  assert.deepEqual(first.diff.nodes, { added: [], removed: [], changed: [] });
  assert.equal(first.history.child, SR(2));
  const small = await site.graph(['maps'], { diff: true, limits: { nodes: 6 } });
  assert.equal(small.diff.state, 'incomplete');
  assert.deepEqual(small.diff.nodes, { added: [], removed: [], changed: [] });
});

test('kept by a page that was not asked for, by the preview and by earlier releases', async () => {
  const preview = { '/start': page('start', { bodyOf: 7, media: [copy(10)], markdown: 8 }) };
  const site = await siteWith({ releases: [{ '/other': OTHER }, { '/start': START, '/other': OTHER }], preview });
  const answer = await site.graph(['start']);
  const reasons = (key) => objectOf(answer, key).referencedBy.reasons.map((r) => r.reason);
  assert.deepEqual(reasons(copy(10)), ['live', 'preview', 'history']);
  assert.deepEqual(reasons(copy(11)), ['live']);
  assert.deepEqual(reasons(body(1)), ['live', 'history'], 'through /other, a page nobody asked for');
  assert.deepEqual(reasons(`content-releases/${site.contents[1]}.json`), ['live']);
  const { retention } = answer.coverage;
  assert.equal(retention.live, 'covered');
  assert.equal(retention.preview, 'covered');
  assert.equal(retention.operations, 'unknown', 'there is no state database');
  assert.deepEqual(retention.history, { state: 'complete', releasesScanned: 2, checkedTo: SR(1), stoppedBy: null });
  assert.equal(retention.state, 'partial');
});

test('reasons are capped, and all are counted', async () => {
  const releases = Array.from({ length: 20 }, (_, i) => ({
    '/start': page('start', { bodyOf: 100 + i, media: [copy(10)] }),
  }));
  const answer = await (await siteWith({ releases })).graph(['start']);
  const { reasons, reasonCount } = objectOf(answer, copy(10)).referencedBy;
  assert.equal(reasons.length, 16);
  assert.equal(reasonCount, 20);
});

test('the preview: its own records and keys, with its Markdown; it has no history to step through', async () => {
  const preview = { '/start': page('start', { bodyOf: 7, media: [copy(10), `preview/${copy(14)}`], markdown: 8 }) };
  const site = await siteWith({ releases: [{ '/start': START }], preview });
  const answer = await site.graph(['start'], { channel: 'preview' });
  assert.equal(objectOf(answer, `preview/blobs/sha256/${HEX(7)}`).presence, 'present');
  assert.deepEqual(objectOf(answer, `preview/markdown/sha256/${HEX(8)}`).roles, ['markdown']);
  assert.equal(objectOf(answer, `preview/${copy(14)}`).presence, 'present');
  assert.deepEqual(answer.history, { parent: null, child: null });
  assert.equal(answer.coverage.release, 'current');
});

test('history: a release is opened from its neighbours; one that never was is refused', async () => {
  const releases = [1, 2, 3].map((n) => ({ '/start': page('start', { bodyOf: n }) }));
  const site = await siteWith({ releases });
  const middle = await site.graph(['start'], { at: SR(2) });
  assert.deepEqual(middle.history, { parent: SR(1), child: SR(3) });
  assert.equal(middle.release.membership, 'proven');
  assert.equal(middle.release.current, false);
  await assert.rejects(site.graph(['start'], { at: SR(77) }), { code: 'INSPECT_RELEASE_UNKNOWN' });
});

test('a release deeper than the share of the request: said so, with no graph and nothing guessed', async () => {
  const releases = Array.from({ length: 40 }, (_, i) => ({ '/start': page('start', { bodyOf: 100 + i }) }));
  const site = await siteWith({ releases });
  const answer = await site.graph(['start'], { at: SR(1) });
  assert.equal(answer.coverage.release, 'beyond-capacity');
  assert.equal(answer.coverage.graph.state, 'incomplete');
  assert.deepEqual(answer.nodes, []);
  assert.deepEqual(answer.selectors[0], { given: { id: 'start' }, pageId: 'start', status: 'unknown' });
  const deeper = await site.graph(['start'], { at: SR(1), limits: { historyRecords: 1000, records: 2000 } });
  assert.equal(deeper.release.membership, 'proven');
});

test('a content release that is missing: the record itself is the problem', async () => {
  const site = await siteWith({
    releases: [{ '/start': START }],
    wrap: (store) => ({
      ...store,
      readBounded: (key, ...rest) =>
        key.startsWith('content-releases/') ? Promise.resolve({ status: 'missing' }) : store.readBounded(key, ...rest),
    }),
  });
  const answer = await site.graph(['start']);
  assert.equal(answer.nodes.length, 1);
  assert.equal(answer.nodes[0].kind, 'record');
  assert.deepEqual(answer.nodes[0].problems, [{ code: 'RECORD_MISSING' }]);
  assert.equal(answer.coverage.graph.state, 'incomplete');
  assert.equal(answer.selectors[0].status, 'unknown');
});

test('a store without head: unsupported, never read instead', async () => {
  const wrap = ({ head: _head, ...store }) => store;
  const site = await siteWith({ releases: [{ '/start': START }], wrap });
  const answer = await site.graph(['start']);
  const { presence } = answer.coverage;
  assert.equal(presence.state, 'unsupported');
  assert.equal(presence.started, 0);
  assert.equal(presence.unsupported, presence.checkable);
  assert.equal(
    objectOf(answer, `content-releases/${site.contents[0]}.json`).presence,
    'present',
    'a record that was read',
  );
});

test('a check that fails says so: it is not a missing object, and the answer is not kept', async () => {
  let failing = true;
  const wrap = (store) => ({
    ...store,
    head: (key) => (failing && key === copy(10) ? Promise.reject(new Error('503')) : store.head(key)),
  });
  const site = await siteWith({ releases: [{ '/start': START }], wrap });
  const answer = await site.graph(['start']);
  assert.equal(objectOf(answer, copy(10)).presence, 'failed');
  assert.deepEqual(objectOf(answer, copy(10)).problems, [{ code: 'OBJECT_CHECK_FAILED' }]);
  assert.equal(answer.coverage.presence.failed, 1);
  failing = false;
  const again = await site.graph(['start']);
  assert.equal(again.cached, false);
  assert.equal(objectOf(again, copy(10)).presence, 'present');
});

test('a site without a release, and one that is not bound', async () => {
  const site = await siteWith({ releases: [] });
  await assert.rejects(site.graph(['start']), { code: 'INSPECT_NO_RELEASE' });
  await assert.rejects(site.graph(['start'], { channel: 'preview' }), { code: 'INSPECT_NO_RELEASE' });
  const other = { ...site.site, id: 'another' };
  await assert.rejects(site.inspector.graph(requestOf(other, ['start'])), { code: 'SITE_BINDING_CONFLICT' });
});
