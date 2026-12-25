// Invariant: what cannot be read is unreadable everywhere: never absent, never added or removed, never covered, and no
// answer that holds it is kept. Each kind of damage, at each place an inspection reads, for each thing the answer says.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { storageGraphSchema } from '../../dist/core/sites/storage-graph-schema.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { SR, copy, dataFile, makeSite, nodeOf, page, putJson, requestOf, tampered, usesKey } from './graph-site.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'storage-graph-knowledge-'));
after(() => rm(ROOT, { recursive: true, force: true }));
let dirs = 0;

const FILES = { 'data/a.csv': dataFile(20, 'csv') };
const MEDIA = [copy(10), copy(20, 'csv')];
const start = (bodyOf) => page('start', { bodyOf, media: MEDIA, files: FILES, uses: 30, title: 'Start' });
const other = (bodyOf) => page('other', { bodyOf, media: [copy(11)] });
const RELEASES = [
  { '/other': other(5), '/start': start(1) },
  { '/other': other(6), '/start': start(2) },
];
const PREVIEW = { '/other': other(7), '/start': start(3) };

/** A site whose records `broken` changes on the way out; `ask` checks the schema of every answer. */
async function siteWith(options = {}) {
  const store = createMemoryStore();
  const made = await makeSite(store, path.join(ROOT, `state-${(dirs += 1)}`), { releases: RELEASES, ...options });
  const broken = {};
  const inspector = new StorageInspector({ storeOf: () => tampered(store, () => broken) });
  const ask = async (request, pages = ['start']) =>
    storageGraphSchema.parse(await inspector.graph(requestOf(made.site, pages, request)));
  const contentKey = (n) => `content-releases/${made.contents[n]}.json`;
  return { ...made, store, broken, ask, contentKey };
}

const NOTHING = { added: [], removed: [], changed: [] };

function assertNoChanges({ diff, coverage }, what) {
  assert.notEqual(diff.state, 'complete', what);
  assert.equal(coverage.diff.state, diff.state, what);
  assert.deepEqual([diff.nodes, diff.edges, diff.baseNodes], [NOTHING, { added: [], removed: [] }, []], what);
}

async function assertNotKept(site, request, what, pages) {
  assert.equal((await site.ask(request, pages)).cached, false, `${what}: an answer that holds it is not kept`);
}

const metadata = (change) => (entry) => ({ ...entry, metadata: { ...entry.metadata, ...change } });

/** What can be wrong with an entry. `whole`: nothing of it can be used; else one thing it names. */
// `quiet`: it says nothing false about what is referenced, so "kept by" does not suffer; only the page's digest does.
const DAMAGE = {
  'no media list': { whole: true, change: (entry) => ({ ...entry, media: null }) },
  'no metadata': { whole: true, change: (entry) => ({ ...entry, metadata: null }) },
  'a title that is no text': { whole: true, change: metadata({ title: 5 }) },
  'a source digest that is none': { whole: true, change: (entry) => ({ ...entry, source_digest: 'x' }) },
  'nothing at all': { whole: true, nameless: true, change: () => null },
  'no page ID': { whole: true, nameless: true, change: (entry) => ({ ...entry, page_id: 7 }) },
  'a body digest that is none': { change: (entry) => ({ ...entry, body: 'sha256:x' }) },
  'a media key no grammar allows': { change: (entry) => ({ ...entry, media: [...entry.media, 'private/x.png'] }) },
  'a media key that is no text': { change: (entry) => ({ ...entry, media: [...entry.media, { a: 1 }] }) },
  'a file fact without a digest': { change: metadata({ files: { 'data/a.csv': { ext: 'csv' } } }) },
  'a fraction, which no record may hold': { quiet: true, change: metadata({ share: 0.5 }) },
  'companions that are no list': { change: metadata({ files: { a: { ...dataFile(20, 'csv'), companions: 5 } } }) },
  'file facts that are no object': { change: metadata({ files: 5 }) },
  'a binding that is no object': { change: metadata({ entities: 5 }) },
};

const damagedAt = (at, change) => (record) => ({
  ...record,
  entries: { ...record.entries, [at]: change(record.entries[at]) },
});

describe('an entry, or something it names, cannot be read', () => {
  test('of the page asked for: the graph is not whole and nothing is compared', async () => {
    for (const [what, { change, whole, quiet }] of Object.entries(DAMAGE)) {
      const site = await siteWith();
      site.broken[site.contentKey(1)] = damagedAt('/start', change);
      const request = { diff: true };
      for (const pages of [['start'], ['/start']]) {
        const answer = await site.ask(request, pages);
        assert.equal(answer.coverage.graph.state, 'incomplete', what);
        assertNoChanges(answer, what);
        assert.equal(answer.selectors[0].status, whole ? 'unknown' : 'resolved', what);
        assert.notEqual(nodeOf(answer, 'page:start')?.inRelease, false, `${what}: nobody said it is absent`);
        assert.equal(answer.coverage.retention.live, quiet ? 'covered' : 'incomplete', what);
        await assertNotKept(site, request, what, pages);
      }
    }
  });

  test('of the version before: nothing is compared; the graph itself is whole', async () => {
    for (const [what, { change, quiet }] of Object.entries(DAMAGE)) {
      const site = await siteWith();
      site.broken[site.contentKey(0)] = damagedAt('/start', change);
      const answer = await site.ask({ diff: true });
      assertNoChanges(answer, what);
      assert.equal(answer.coverage.graph.state, 'complete', what);
      assert.equal(answer.coverage.retention.history.state, quiet ? 'complete' : 'partial', what);
      await assertNotKept(site, { diff: true }, what);
    }
  });

  /** Damage that shows also where the page is only scanned for what it references. */
  const SCANNED = Object.entries(DAMAGE).filter(([, { quiet }]) => !quiet);

  test('of another page: only an entry that names no page puts the asked one in doubt', async () => {
    for (const [what, { change, nameless }] of SCANNED) {
      const site = await siteWith();
      site.broken[site.contentKey(1)] = damagedAt('/other', change);
      const answer = await site.ask({ diff: true }, ['start', 'gone']);
      const status = answer.selectors.map((selector) => selector.status);
      assert.deepEqual(status, ['resolved', nameless ? 'unknown' : 'not-in-release'], what);
      if (nameless) assertNoChanges(answer, what);
      assert.equal(answer.coverage.retention.live, 'incomplete', `${what}: "kept by" may miss that page`);
      assert.deepEqual(answer.coverage.retention.problems, ['RECORD_INVALID'], what);
      await assertNotKept(site, { diff: true }, what, ['start', 'gone']);
    }
  });

  test('of a page only the version before could name', async () => {
    const site = await siteWith({ releases: [{ '/old': start(1) }, { '/start': start(2) }] });
    const read = await site.ask({ diff: true }, ['/old']);
    assert.deepEqual([read.selectors[0].pageId, read.selectors[0].status], ['start', 'resolved']);
    site.broken[site.contentKey(0)] = damagedAt('/old', () => null);
    const answer = await site.ask({ diff: true, refresh: true }, ['/old']);
    assert.deepEqual([answer.selectors[0].pageId, answer.selectors[0].status], [null, 'unknown']);
    assertNoChanges(answer, 'a path nobody can name');
    const without = await site.ask({}, ['/old']);
    assert.equal(without.selectors[0].status, 'unresolved', 'without a comparison only this version is asked');
  });

  test('of the preview, seen from the live version', async () => {
    for (const [what, { change }] of SCANNED) {
      const site = await siteWith({ preview: PREVIEW });
      const { siteRelease } = (await site.ask({ channel: 'preview' })).release;
      const [record] = [JSON.parse((await site.store.get(`preview/site-releases/${siteRelease}.json`)).body)];
      site.broken[`preview/content-releases/${record.content_release}.json`] = damagedAt('/other', change);
      const { retention } = (await site.ask({ refresh: true })).coverage;
      assert.equal(retention.preview, 'incomplete', what);
      assert.deepEqual([retention.live, retention.history.state], ['covered', 'complete'], what);
      await assertNotKept(site, {}, what);
    }
  });
});

/** What can happen to one record on its way: it fails, it is no JSON object of its kind, it is not there. */
const failed = () => {
  throw new StoreError('unavailable', 'the store did not answer');
};

describe('the ref of the other channel', () => {
  const channels = { live: 'preview', preview: 'live' };
  const damages = { 'its read fails': failed, 'it names no release': () => ({}), 'it is no object': () => 5 };

  test('absent, then there but unreadable: the kept answer is not given', async () => {
    for (const [what, damage] of Object.entries(damages)) {
      const site = await siteWith();
      const before = await site.ask();
      assert.equal(before.coverage.retention.preview, 'covered', 'there is no preview');
      assert.equal((await site.ask()).cached, true);
      await putJson(site.store, 'refs/preview.json', { site_release: SR(900), generation: 1 });
      site.broken['refs/preview.json'] = damage;
      const answer = await site.ask();
      assert.equal(answer.cached, false, what);
      assert.equal(answer.coverage.retention.preview, 'incomplete', what);
      assert.equal(answer.coverage.retention.history.state, 'complete', `${what}: only the preview is in doubt`);
      await assertNotKept(site, {}, what);
    }
  });

  /** The binding check reads the live ref first, only to see that there is one; the damage comes after it. */
  const afterFirst = (damage) => {
    let calls = 0;
    return (record) => ((calls += 1) === 1 ? record : damage(record));
  };

  test('unreadable, then recovered, on both channels', async () => {
    for (const [channel, unread] of Object.entries(channels)) {
      for (const [what, damage] of Object.entries(damages)) {
        const site = await siteWith({ preview: PREVIEW });
        const hurt = () => (unread === 'live' ? afterFirst(damage) : damage);
        site.broken[`refs/${unread}.json`] = hurt();
        const answer = await site.ask({ channel });
        assert.equal(answer.coverage.retention[unread], 'incomplete', `${channel}: ${what}`);
        site.broken[`refs/${unread}.json`] = hurt();
        await assertNotKept(site, { channel }, `${channel}: ${what}`);
        delete site.broken[`refs/${unread}.json`];
        const again = await site.ask({ channel });
        assert.equal(again.cached, false, `${channel}: ${what}`);
        assert.equal(again.coverage.retention[unread], 'covered', `${channel}: ${what}`);
        assert.equal((await site.ask({ channel })).cached, true, `${channel}: ${what}`);
      }
    }
  });

  test('one request reads each ref for its heads once, whatever came of it', async () => {
    const site = await siteWith();
    const reads = [];
    site.broken['refs/preview.json'] = () => (reads.push('preview'), failed());
    await putJson(site.store, 'refs/preview.json', {});
    await site.ask();
    assert.equal(reads.length, 1, 'the scan does not ask again and see something else');
  });
});

describe('a read that fails is not kept, and the next ordinary request sees the store again', () => {
  const uses = usesKey(30);
  const places = {
    'a private record of a page': { key: () => uses, request: {} },
    'the site release before': { key: () => `site-releases/${SR(1)}.json`, request: { diff: true } },
    'the content of the release before': { key: (site) => site.contentKey(0), request: { diff: true } },
    'an earlier version, for "kept by"': { key: (site) => site.contentKey(0), request: {} },
  };

  test('each place', async () => {
    for (const [what, { key, request }] of Object.entries(places)) {
      const site = await siteWith();
      site.broken[key(site)] = failed;
      const first = await site.ask(request);
      assert.equal(first.cached, false, what);
      if (request.diff) assert.equal(first.diff.state, 'unavailable', what);
      delete site.broken[key(site)];
      const again = await site.ask(request);
      assert.equal(again.cached, false, `${what}: seen anew`);
      assert.equal(again.coverage.presence.state, 'complete', what);
      assert.equal(again.coverage.retention.history.state, 'complete', what);
      if (request.diff) assert.equal(again.diff.state, 'complete', what);
      assert.equal((await site.ask(request)).cached, true, `${what}: a whole answer is kept`);
    }
  });

  test('a private record that failed is counted, and the presence section is not complete', async () => {
    const site = await siteWith();
    site.broken[uses] = failed;
    const { presence } = (await site.ask()).coverage;
    assert.deepEqual(presence.records, { total: 1, present: 0, missing: 0, failed: 1, unchecked: 0 });
    assert.equal(presence.failed, 0, 'no check of a file failed');
    assert.deepEqual([presence.state, presence.stoppedBy], ['partial', 'store-failed']);
  });
});

test('a site release that names no releases, and one that hides its parent, are broken, not first', async () => {
  const site = await siteWith();
  const [head, before] = [`site-releases/${SR(2)}.json`, `site-releases/${SR(1)}.json`];
  site.broken[head] = (record) => ({ ...record, content_release: '../x' });
  const answer = await site.ask({ diff: true });
  assert.equal(answer.coverage.release, 'broken');
  assert.equal(answer.release.contentRelease, null);
  delete site.broken[head];
  site.broken[before] = ({ parent: _parent, ...record }) => record;
  const { retention } = (await site.ask({ refresh: true })).coverage;
  assert.equal(retention.history.state, 'partial');
  assert.deepEqual(retention.problems, ['HISTORY_BROKEN']);
});

// Invariant: a page of a record is known only when one entry claims its ID at a page path. Anything else is unreadable
// wherever the record is read, a key that is no page path is never repeated, and no answer that met one is kept.
describe('who a page is', () => {
  const SECRET = '/Users/Private Person/Secret Site';
  const moved = (to) => (record) => {
    const { '/start': entry, ...rest } = record.entries;
    return { ...record, entries: { ...rest, [to]: entry } };
  };
  const twice = (record) => {
    const { '/start': entry, ...rest } = record.entries;
    return { ...record, entries: { '/one': { ...entry, body: `sha256:${'a'.repeat(64)}` }, '/two': entry, ...rest } };
  };
  const CASES = {
    'a key that is a path of the server': { change: moved(SECRET), pages: ['start'] },
    'a key that is no path': { change: moved('start'), pages: ['start'] },
    'two entries with one ID, asked by ID': { change: twice, pages: ['start'] },
    'two entries with one ID, asked by the first path': { change: twice, pages: ['/one'] },
    'two entries with one ID, asked by the second path': { change: twice, pages: ['/two'] },
  };

  for (const [what, { change, pages }] of Object.entries(CASES)) {
    test(`${what}: here`, async () => {
      const site = await siteWith();
      site.broken[site.contentKey(1)] = change;
      for (const times of ['fresh', 'again']) {
        const answer = await site.ask({ diff: true }, pages);
        assert.deepEqual([answer.selectors[0].pageId, answer.selectors[0].status], ['start', 'unknown'], times);
        const node = nodeOf(answer, 'page:start');
        assert.deepEqual([node.path, node.inRelease], [undefined, undefined], times);
        assert.deepEqual(node.problems, [{ code: 'RECORD_INVALID' }], times);
        assert.equal(answer.coverage.graph.state, 'incomplete', times);
        assertNoChanges(answer, times);
        assert.doesNotMatch(JSON.stringify(answer), /Private Person/, times);
        assert.equal(answer.cached, false, times);
      }
    });

    test(`${what}: in the version before`, async () => {
      const releases = [RELEASES[0], { '/other': other(6) }];
      const site = await siteWith({ releases });
      site.broken[site.contentKey(0)] = change;
      for (const times of ['fresh', 'again']) {
        const answer = await site.ask({ diff: true }, ['start']);
        const node = nodeOf(answer, 'page:start');
        assert.deepEqual([node.inRelease, node.path, node.label], [false, undefined, 'start'], times);
        assertNoChanges(answer, times);
        assert.doesNotMatch(JSON.stringify(answer), /Private Person/, times);
        assert.equal(answer.cached, false, times);
      }
    });
  }

  test('of another page nobody asked for: the graph is whole, and the answer is not kept', async () => {
    const site = await siteWith();
    site.broken[site.contentKey(1)] = ({ entries: { '/other': entry, ...rest }, ...record }) => ({
      ...record,
      entries: { ...rest, [SECRET]: entry },
    });
    const answer = await site.ask();
    assert.equal(answer.coverage.graph.state, 'complete');
    await assertNotKept(site, {}, 'a key that is no path');
  });

  test('of another page two entries claim, nobody asked for it: the same', async () => {
    const site = await siteWith();
    site.broken[site.contentKey(1)] = ({ entries, ...record }) => ({
      ...record,
      entries: { ...entries, '/zz-again': entries['/other'] },
    });
    const answer = await site.ask();
    assert.equal(answer.coverage.graph.state, 'complete');
    await assertNotKept(site, {}, 'an ID claimed twice');
  });
});
