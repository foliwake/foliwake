// Speed work package W2: duplicate metadata work removed without weakening checks.
// - One operation's immutable record bytes shared between its readers (createOperationRecords):
//   refs, markers, malformed JSON and wrongly addressed content/code releases are refused.
// - Live and preview provenance chains read concurrently with exactly the sequential result.
// - writeProvenance binds its digests to this operation's write receipts (same record bytes).
// - A site context's own recent 'use' binding check stands for openPublisher()'s; nothing else does.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { codeReleaseId, contentReleaseId, createOperationRecords, createRecordReader } from '../../dist/publish/records.js';
import { storePagesReader, writeProvenance } from '../../dist/sources/provenance.js';
import { createMemoryStore } from '../../dist/store/index.js';

const json = (v) => Buffer.from(JSON.stringify(v));
const cr = { schema: 'content-release/1', html_contract: 1, entries: { '/a': { page_id: 'pg_a', body: { sha256: 'x' }, metadata: {}, media: [] } } };
const crId = contentReleaseId(cr);

test('operation records: accepted only for well-formed immutable records with a matching content address', () => {
  const records = createOperationRecords();
  records.offer('refs/live.json', json({ site_release: 'sr_x' }));
  records.offer('preview/provenance/transition.json', json({}));
  records.offer('provenance/sr_x.json', json({}));
  records.offer('site-releases/sr_bad.json', Buffer.from('{not json'));
  records.offer('site-releases/sr_arr.json', json([1]));
  records.offer(`content-releases/cr_${'0'.repeat(64)}.json`, json(cr)); // wrong address
  const cd = { schema: 'code-release/1', html_contract: 1, files: {} };
  records.offer(`code-releases/cd_${'1'.repeat(64)}.json`, json(cd)); // wrong address
  assert.equal(records.size, 0);
  records.offer(`content-releases/${crId}.json`, Buffer.from(canonicalBytes(cr)));
  records.offer(`preview/content-releases/${crId}.json`, Buffer.from(canonicalBytes(cr)));
  records.offer('site-releases/sr_ok.json', json({ content_release: crId }));
  records.offer(`code-releases/${codeReleaseId(cd)}.json`, json(cd));
  assert.equal(records.size, 4);
  // A private copy: changing the offered buffer later cannot change what readers get.
  const bytes = json({ content_release: crId, n: 1 });
  records.offer('site-releases/sr_copy.json', bytes);
  bytes.fill(32);
  assert.equal(JSON.parse(records.get('site-releases/sr_copy.json').toString()).n, 1);
});

test('the record reader uses shared bytes instead of a store read, and offers what it reads', async () => {
  const store = createMemoryStore();
  await store.putCreateOnly(`content-releases/${crId}.json`, canonicalBytes(cr));
  await store.putCreateOnly('site-releases/sr_one.json', json({ content_release: crId }));
  let gets = 0;
  const counting = { get: (k) => ((gets += 1), store.get(k)) };
  const records = createOperationRecords();
  const first = createRecordReader(counting, records);
  await first(`content-releases/${crId}.json`);
  await first('site-releases/sr_one.json');
  assert.equal(gets, 2);
  const second = createRecordReader(counting, records); // another reader of the same operation
  assert.deepEqual(await second(`content-releases/${crId}.json`), cr);
  assert.equal(gets, 2, 'no second read of the same immutable record');
  // A missing record is never remembered as missing.
  await assert.rejects(second('site-releases/sr_missing.json'));
  await store.putCreateOnly('site-releases/sr_missing.json', json({ content_release: crId }));
  assert.ok(await second('site-releases/sr_missing.json'));
});

// ---- concurrent provenance chains: same result as the sequential read
async function chainStore() {
  const store = createMemoryStore();
  for (const prefix of ['', 'preview/']) {
    const channel = prefix ? 'preview' : 'live';
    await store.putCreateOnly(`${prefix}provenance/transition.json`, json({ schema: 'provenance-transition/1', from_generation: 1 }));
    let parent = null;
    for (let g = 1; g <= 3; g++) {
      const id = `sr_${channel}${g}`;
      const content = { ...cr, entries: { [`/${channel}/${g}`]: { page_id: `pg_${channel}_${g}` } } };
      const cid = contentReleaseId(content);
      await store.putCreateOnly(`${prefix}content-releases/${cid}.json`, canonicalBytes(content));
      await store.putCreateOnly(`${prefix}site-releases/${id}.json`, json({ content_release: cid, parent }));
      await store.putCreateOnly(`${prefix}provenance/${id}.json`, json({ schema: 'release-provenance/1', site: 's', channel, site_release: id }));
      parent = id;
    }
    await store.putCreateOnly(`refs/${channel}.json`, json({ site_release: parent, generation: 3 }));
  }
  return store;
}

// The pre-W2 sequential reader, as a reference (live chain, then preview chain).
function sequentialReference(store) {
  return async (stopAt) => {
    const out = [];
    for (const channel of ['live', 'preview']) {
      const read = await storePagesReader({ get: (k) => (k.startsWith('preview/') || k === 'refs/preview.json') === (channel === 'preview') ? store.get(k) : Promise.resolve({ status: 'missing' }) }, 's')(stopAt);
      out.push(read);
    }
    return out;
  };
}

test('live and preview chains are read concurrently and give the sequential result', async () => {
  const store = await chainStore();
  let inFlight = 0;
  let overlap = false;
  const seen = new Set();
  const slow = {
    get: async (key) => {
      inFlight += 1;
      seen.add(key.startsWith('preview/') || key === 'refs/preview.json' ? 'preview' : 'live');
      if (inFlight > 1 && seen.size === 2) overlap = true;
      await new Promise((r) => setTimeout(r, 2));
      inFlight -= 1;
      return store.get(key);
    },
  };
  const read = await storePagesReader(slow, 's')({ live: null, preview: null });
  assert.ok(overlap, 'the two chains overlapped');
  const [liveOnly, previewOnly] = await sequentialReference(store)({ live: null, preview: null });
  assert.deepEqual(read.heads, { live: liveOnly.heads.live, preview: previewOnly.heads.preview });
  assert.deepEqual(read.pages, [...liveOnly.pages, ...previewOnly.pages], 'live pages first, then preview, each in chain order');
  assert.deepEqual(read.releases, [...liveOnly.releases, ...previewOnly.releases]);
  assert.deepEqual(read.transitions, { live: 1, preview: 1 });
  // Records it verified are offered to the operation.
  const records = createOperationRecords();
  await storePagesReader(store, 's', { records })({ live: null, preview: null });
  assert.equal(records.size, 12, '3 site + 3 content releases per channel');
});

test('a missing record in either chain is null; a malformed ref is null; a missing bucket is empty', async () => {
  for (const broken of ['preview/site-releases/sr_preview2.json', 'site-releases/sr_live3.json']) {
    const store = await chainStore();
    const hidden = { get: (k) => (k === broken ? Promise.resolve({ status: 'missing' }) : store.get(k)) };
    assert.equal(await storePagesReader(hidden, 's')({ live: null, preview: null }), null, broken);
  }
  const store = await chainStore();
  const malformed = { get: (k) => (k === 'refs/preview.json' ? Promise.resolve({ status: 'ok', body: json({ nope: 1 }), token: '"t"' }) : store.get(k)) };
  assert.equal(await storePagesReader(malformed, 's')({ live: null, preview: null }), null);
  const failing = { get: (k) => (k === 'refs/live.json' ? Promise.reject(Object.assign(new Error('x NoSuchBucket'), { status: 404 })) : store.get(k)) };
  assert.deepEqual(await storePagesReader(failing, 's')({ live: null, preview: null }), { heads: { live: null, preview: null }, pages: [], releases: [], transitions: { live: null, preview: null } });
  const other = { get: (k) => (k === 'refs/preview.json' ? Promise.reject(new Error('reset')) : store.get(k)) };
  assert.equal(await storePagesReader(other, 's')({ live: null, preview: null }), null, 'an error in one chain is null after both settled');
});

test('history limit: a live limit decides alone (like the sequential read); a preview limit keeps live', async () => {
  const store = await chainStore();
  const live = await storePagesReader(store, 's', { maxChain: 2 })({ live: null, preview: 'sr_preview3' });
  assert.equal(live.error.code, 'SOURCE_HISTORY_LIMIT');
  assert.match(live.error.message, /live release history/);
  assert.equal(live.heads.preview, null, 'preview not part of the result');
  const preview = await storePagesReader(store, 's', { maxChain: 2 })({ live: 'sr_live3', preview: null });
  assert.match(preview.error.message, /preview release history/);
  assert.equal(preview.heads.live.site_release, 'sr_live3');
});

test('writeProvenance: the same record from write receipts as from read-backs, without the reads', async () => {
  const content = cr;
  const srBytes = json({ content_release: crId, parent: null });
  const make = async () => {
    const store = createMemoryStore();
    await store.putCreateOnly('site-releases/sr_p.json', srBytes);
    await store.putCreateOnly(`content-releases/${crId}.json`, canonicalBytes(content));
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE source_meta (site TEXT, key TEXT, value TEXT, PRIMARY KEY (site, key))');
    db.prepare("INSERT INTO source_meta VALUES ('s', 'db_instance', 'inst-1'), ('s', 'ledger_seq', '3'), ('s', 'provenance_from_live', '1')").run();
    let gets = 0;
    return { store: { get: (k) => ((gets += 1), store.get(k)), putCreateOnly: (...a) => store.putCreateOnly(...a) }, raw: store, db, gets: () => gets };
  };
  const a = await make();
  await writeProvenance({ store: a.store, db: a.db, site: 's', channel: 'live', siteRelease: 'sr_p', contentRelease: crId, generation: 2 });
  const b = await make();
  const receipts = new Map([['site-releases/sr_p.json', srBytes], [`content-releases/${crId}.json`, Buffer.from(canonicalBytes(content))]]);
  await writeProvenance({ store: b.store, db: b.db, site: 's', channel: 'live', siteRelease: 'sr_p', contentRelease: crId, generation: 2, known: (k) => receipts.get(k) });
  assert.equal(a.gets(), 2);
  assert.equal(b.gets(), 0, 'no read-back of this operation\'s own records');
  const recA = (await a.raw.get('provenance/sr_p.json')).body;
  const recB = (await b.raw.get('provenance/sr_p.json')).body;
  assert.ok(recA.equals(recB), 'byte-identical provenance record');
  assert.equal(JSON.parse(recB).site_release_digest, digestBytes(srBytes));
  // A receipt does not bypass the content-address check of the manifest.
  const c = await make();
  const wrong = new Map([[`content-releases/${crId}.json`, json({ ...content, extra: 1 })]]);
  await assert.rejects(writeProvenance({ store: c.store, db: c.db, site: 's', channel: 'live', siteRelease: 'sr_p', contentRelease: crId, generation: 2, known: (k) => wrong.get(k) }), /content-addressed name/);
});
