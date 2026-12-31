// Named versions in History (overnight task 2026-10-25 §D): the per-site
// named-versions object (src/history/names.ts) and its admin API
// (src/history/admin.ts). Real publisher on a memory store
// (test/history/fixture.js); the admin API reads history through the S3
// client with an injected GET-only fetch, and writes names through the
// `namesStore` hook (the same memory store, observed).
//
// Proves: name two releases, rename, remove; duplicates allowed and ordered by
// publication time; the stated-revision conflict (409 with the current
// state), including real concurrent renames; races on different releases do
// not conflict and lose nothing; not-published and cross-site releases are
// refused; validation; a failed or lost write; a corrupt record; restart
// (fresh instances read the same object); an unavailable named release; GET
// never writes; and refs/live.json, refs/preview.json and every key other than
// the names object are byte-for-byte unchanged by every naming operation.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { startAdminHistory } from '../../dist/history/admin.js';
import { NAMES_KEY, NAME_MAX_LENGTH, NamedVersions, validateName } from '../../dist/history/names.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll } from '../publish/helpers.js';
import { LIVE_HOST, SITE, TIMES, buildHistoryFixture } from './fixture.js';

let fx;
let memory;
/** Keys hidden from history reads (an unavailable release). */
const hidden = new Set();

async function bytesOf(keys) {
  const out = {};
  for (const key of keys) {
    const got = await memory.get(key);
    out[key] = got.status === 'ok' ? `${got.token} ${got.body.toString('base64')}` : 'missing';
  }
  return out;
}
const otherKeys = () => memory.keys().filter((k) => k !== NAMES_KEY).sort();
const writesSince = (mark) => memory.log.slice(mark).filter(([op]) => op !== 'get');

before(async () => {
  memory = createMemoryStore();
  fx = await buildHistoryFixture(memory);
});

after(async () => {
  fx?.publisher.close();
  await cleanupAll();
});

describe('validateName', () => {
  test('trims and normalizes; refuses empty, too long, control and direction characters; non-strings', () => {
    assert.equal(validateName('  Before redesign  '), 'Before redesign');
    assert.equal(validateName('Café'), 'Café', 'NFC');
    assert.equal(validateName('x'.repeat(NAME_MAX_LENGTH)), 'x'.repeat(NAME_MAX_LENGTH));
    assert.equal(validateName('\u{1F600}'.repeat(NAME_MAX_LENGTH)).length, NAME_MAX_LENGTH * 2, 'counted in code points, not UTF-16 units');
    assert.equal(validateName('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>', 'markup is ordinary text (escaped where rendered)');
    for (const bad of ['', '   ', 'x'.repeat(NAME_MAX_LENGTH + 1), 'a\nb', 'a\tb', 'a\u0000b', 'a\u007fb', 'a\u0085b', 'a b', 'evil‮gnp.exe', 'a⁦b', null, undefined, 42, ['x'], { name: 'x' }]) {
      assert.throws(() => validateName(bad), (e) => e.status === 400 && e.code === 'NAME_INVALID' && typeof e.extra.fields.name === 'string', JSON.stringify(bad));
    }
  });
});

describe('NamedVersions on the site bucket', () => {
  const prove = (release) => async () => {
    const { SiteHistory, stateDatabaseLookup } = await import('../../dist/history/chain.js');
    return new SiteHistory({ site: SITE, store: memory, lookup: stateDatabaseLookup(fx.dbPath) }).entry(release);
  };

  test('name two releases, rename one, remove one; only the names object is ever written; live/preview refs unchanged', async () => {
    const r = fx.releases;
    const refs = await bytesOf(['refs/live.json', 'refs/preview.json']);
    const keysBefore = otherKeys();
    const others = await bytesOf(keysBefore);
    const mark = memory.log.length;
    const names = new NamedVersions({ site: SITE, store: memory });

    assert.deepEqual(await names.all(), [], 'nothing named yet (the object does not exist)');
    const a = await names.set({ release: r.R1, name: 'Launch', expected: null, prove: prove(r.R1) });
    assert.equal(a.changed, true);
    assert.deepEqual([a.version.release, a.version.name, a.version.liveFrom, a.version.timeQuality, a.version.event], [r.R1, 'Launch', TIMES.R1, 'exact', 'content_publish']);
    const b = await names.set({ release: r.R3, name: 'Before redesign', expected: null, prove: prove(r.R3) });
    assert.equal(b.version.liveFrom, TIMES.R3);
    let all = await names.all();
    assert.deepEqual(all.map((v) => [v.release, v.name]), [[r.R3, 'Before redesign'], [r.R1, 'Launch']], 'newest publication first');

    const renamed = await names.set({ release: r.R1, name: 'First launch', expected: a.version.revision, prove: async () => assert.fail('an already-named release is not proven again') });
    assert.notEqual(renamed.version.revision, a.version.revision, 'a new revision per change');
    assert.equal(renamed.version.liveFrom, TIMES.R1, 'the publication time does not change on rename');
    const same = await names.set({ release: r.R1, name: '  First launch ', expected: renamed.version.revision, prove: prove(r.R1) });
    assert.deepEqual([same.changed, same.version.revision], [false, renamed.version.revision], 'validated and trimmed again: unchanged');
    await assert.rejects(names.set({ release: r.R1, name: 'a\nb', expected: renamed.version.revision, prove: prove(r.R1) }), (e) => e.code === 'NAME_INVALID');

    const current = (await names.all()).find((v) => v.release === r.R1);
    assert.deepEqual(await names.remove({ release: r.R1, expected: current.revision }), { removed: true });
    all = await names.all();
    assert.deepEqual(all.map((v) => v.name), ['Before redesign']);

    const writes = writesSince(mark);
    assert.ok(writes.length >= 4);
    assert.ok(writes.every(([, key]) => key === NAMES_KEY), `only ${NAMES_KEY} was written: ${JSON.stringify(writes)}`);
    assert.deepEqual(await bytesOf(['refs/live.json', 'refs/preview.json']), refs, 'live and preview refs: same bytes and token');
    assert.deepEqual(otherKeys(), keysBefore, 'no object added or removed besides the names object');
    assert.deepEqual(await bytesOf(keysBefore), others, 'every other object byte-for-byte unchanged');
    // Clean up for the next tests.
    const left = (await names.all())[0];
    await names.remove({ release: left.release, expected: left.revision });
  });

  test('duplicate names are allowed (distinguished by publication time); the same name again is a no-op', async () => {
    const r = fx.releases;
    const names = new NamedVersions({ site: SITE, store: memory });
    const x = await names.set({ release: r.R2, name: 'Demo', expected: null, prove: prove(r.R2) });
    const y = await names.set({ release: r.R4a, name: 'Demo', expected: null, prove: prove(r.R4a) });
    assert.deepEqual((await names.all()).map((v) => [v.name, v.liveFrom]), [['Demo', TIMES.R4a], ['Demo', TIMES.R2]]);
    const mark = memory.log.length;
    const again = await names.set({ release: r.R2, name: 'Demo', expected: x.version.revision, prove: prove(r.R2) });
    assert.deepEqual([again.changed, again.version.revision], [false, x.version.revision]);
    assert.deepEqual(writesSince(mark), [], 'no write for an unchanged name');
    await names.remove({ release: r.R2, expected: x.version.revision });
    await names.remove({ release: r.R4a, expected: y.version.revision });
  });

  test('stale revisions conflict with the current state; concurrent renames: exactly one wins, nothing is lost silently', async () => {
    const r = fx.releases;
    const names = new NamedVersions({ site: SITE, store: memory });
    const first = await names.set({ release: r.R2, name: 'Original', expected: null, prove: prove(r.R2) });
    // Naming again with "it has no name" is a conflict, not an overwrite.
    await assert.rejects(names.set({ release: r.R2, name: 'Other', expected: null, prove: prove(r.R2) }), (e) => e.status === 409 && e.code === 'NAME_CONFLICT' && e.extra.currentRevision === first.version.revision && e.extra.current.name === 'Original');
    // Two separate instances (two admin processes): same expected revision, run together.
    const p1 = new NamedVersions({ site: SITE, store: memory });
    const p2 = new NamedVersions({ site: SITE, store: memory });
    const results = await Promise.allSettled([
      p1.set({ release: r.R2, name: 'Rename A', expected: first.version.revision, prove: prove(r.R2) }),
      p2.set({ release: r.R2, name: 'Rename B', expected: first.version.revision, prove: prove(r.R2) }),
    ]);
    const won = results.filter((x) => x.status === 'fulfilled');
    const lost = results.filter((x) => x.status === 'rejected');
    assert.equal(won.length, 1, JSON.stringify(results.map((x) => x.status)));
    assert.equal(lost.length, 1);
    assert.equal(lost[0].reason.code, 'NAME_CONFLICT');
    assert.equal(lost[0].reason.extra.current.name, won[0].value.version.name, 'the loser is told the winning name');
    assert.equal((await names.all()).find((v) => v.release === r.R2).name, won[0].value.version.name);
    // A stale removal is refused too.
    await assert.rejects(names.remove({ release: r.R2, expected: first.version.revision }), (e) => e.code === 'NAME_CONFLICT');
    await names.remove({ release: r.R2, expected: won[0].value.version.revision });
    await assert.rejects(names.remove({ release: r.R2, expected: won[0].value.version.revision }), (e) => e.code === 'NAME_CONFLICT' && e.extra.current === null, 'already removed');
  });

  test('concurrent names on DIFFERENT releases from separate instances all land (CAS retry, no false conflict)', async () => {
    const r = fx.releases;
    const ids = [r.init, r.R1, r.R2, r.R3, r.R4a, r.R4b];
    const results = await Promise.all(ids.map((release, i) => new NamedVersions({ site: SITE, store: memory }).set({ release, name: `Parallel ${i}`, expected: null, prove: prove(release) })));
    const all = await new NamedVersions({ site: SITE, store: memory }).all();
    assert.equal(all.length, ids.length, 'every name is stored');
    for (const { version } of results) assert.equal(all.find((v) => v.release === version.release).revision, version.revision);
    const names = new NamedVersions({ site: SITE, store: memory });
    for (const v of all) await names.remove({ release: v.release, expected: v.revision });
    assert.deepEqual(await names.all(), []);
  });

  test('pagination over the index (cursor = release of the previous page’s last entry)', async () => {
    const r = fx.releases;
    const names = new NamedVersions({ site: SITE, store: memory });
    const ids = [r.R1, r.R2, r.R3, r.R4a, r.R4b];
    for (const id of ids) await names.set({ release: id, name: `Page ${id.slice(3, 7)}`, expected: null, prove: prove(id) });
    const one = await names.page({ limit: 2 });
    assert.deepEqual([one.versions.length, one.total], [2, 5]);
    const two = await names.page({ cursor: one.next, limit: 2 });
    const three = await names.page({ cursor: two.next, limit: 2 });
    assert.equal(three.next, null);
    assert.deepEqual([...one.versions, ...two.versions, ...three.versions].map((v) => v.liveFrom), [TIMES.R4b, TIMES.R4a, TIMES.R3, TIMES.R2, TIMES.R1]);
    await assert.rejects(names.page({ cursor: `sr_${'0'.repeat(32)}` }), RangeError);
    for (const v of await names.all()) await names.remove({ release: v.release, expected: v.revision });
  });

  test('a release that is not published history of this site cannot be named', async () => {
    const names = new NamedVersions({ site: SITE, store: memory });
    const mark = memory.log.length;
    await assert.rejects(names.set({ release: `sr_${'e'.repeat(32)}`, name: 'Ghost', expected: null, prove: prove(`sr_${'e'.repeat(32)}`) }), (e) => e.status === 404 && e.code === 'HISTORY_NOT_PUBLISHED');
    assert.deepEqual(writesSince(mark), []);
  });

  test('a failed write changes nothing; a lost response after the write applied is recognized as saved', async () => {
    const r = fx.releases;
    const refs = await bytesOf(['refs/live.json', 'refs/preview.json']);
    const names = new NamedVersions({ site: SITE, store: memory });
    const base = await names.set({ release: r.R1, name: 'Stable', expected: null, prove: prove(r.R1) });
    const before = await bytesOf([NAMES_KEY]);
    memory.injectFault({ op: 'putIfMatch', key: NAMES_KEY, when: 'before', kind: 'transient' });
    await assert.rejects(names.set({ release: r.R1, name: 'Broken', expected: base.version.revision, prove: prove(r.R1) }), (e) => e.status === 503 && e.code === 'NAMES_WRITE_FAILED');
    assert.deepEqual(await bytesOf([NAMES_KEY]), before, 'the names object is unchanged');
    assert.deepEqual(await bytesOf(['refs/live.json', 'refs/preview.json']), refs, 'publication state unchanged');
    memory.injectFault({ op: 'putIfMatch', key: NAMES_KEY, when: 'after', kind: 'transient' });
    const saved = await names.set({ release: r.R1, name: 'Saved despite lost reply', expected: base.version.revision, prove: prove(r.R1) });
    assert.equal((await names.all()).find((v) => v.release === r.R1).revision, saved.version.revision);
    memory.injectFault({ op: 'get', key: NAMES_KEY, when: 'before', kind: 'transient' });
    await assert.rejects(names.all(), (e) => e.status === 503 && e.code === 'NAMES_UNREACHABLE');
    await names.remove({ release: r.R1, expected: saved.version.revision });
  });

  test('restart: a fresh instance reads the names written by another', async () => {
    const r = fx.releases;
    const a = await new NamedVersions({ site: SITE, store: memory }).set({ release: r.R4b, name: 'Kept across restarts', expected: null, prove: prove(r.R4b) });
    const fresh = new NamedVersions({ site: SITE, store: memory });
    assert.deepEqual(await fresh.all(), [a.version]);
    await fresh.remove({ release: r.R4b, expected: a.version.revision });
  });

  test('a corrupt, foreign or unknown-format object is never used or overwritten', async () => {
    const corruptStore = createMemoryStore();
    const names = new NamedVersions({ site: SITE, store: corruptStore });
    for (const body of ['{not json', JSON.stringify({ format: 'foliwake.named-versions/1', site: 'another-site', versions: {} }), JSON.stringify({ format: 'foliwake.named-versions/9', site: SITE, versions: {} }), JSON.stringify({ format: 'foliwake.named-versions/1', site: SITE, versions: { [`sr_${'a'.repeat(32)}`]: { name: 'x\ny' } } })]) {
      const fresh = createMemoryStore();
      await fresh.putCreateOnly(NAMES_KEY, Buffer.from(body));
      const n = new NamedVersions({ site: SITE, store: fresh });
      await assert.rejects(n.all(), (e) => e.status === 500 && e.code === 'NAMES_UNREADABLE', body);
      await assert.rejects(n.set({ release: `sr_${'a'.repeat(32)}`, name: 'x', expected: null, prove: async () => assert.fail('not reached') }), (e) => e.code === 'NAMES_UNREADABLE');
      assert.equal((await fresh.get(NAMES_KEY)).body.toString(), body, 'not overwritten');
    }
    assert.deepEqual(await names.all(), []);
  });
});

describe('admin API: named versions', () => {
  let history;
  const otherMemory = createMemoryStore(); // the bucket of a second site
  const OTHER = 'other';
  const writeLog = [];
  const observed = (store) => ({
    kind: 'observed',
    get: (key) => store.get(key),
    putCreateOnly: (key, bytes, type) => (writeLog.push(key), store.putCreateOnly(key, bytes, type)),
    putIfMatch: (key, bytes, token, type) => (writeLog.push(key), store.putIfMatch(key, bytes, token, type)),
  });
  /** An admin Site whose S3 client reads `store` (injected GET-only fetch, no network). */
  const siteOf = (id, store) => ({
    id,
    missingCredentials: [],
    storageTarget: `isolated-${id}`,
    dbPath: id === SITE ? fx.dbPath : null,
    liveHosts: [id === SITE ? LIVE_HOST : `${id}.example.test`],
    liveUrl: null,
    addresses: { historyUrlPattern: null },
    store: {
      endpoint: 'http://127.0.0.1:9',
      bucket: 'isolated',
      accessKeyId: 'fake-test-key',
      secretAccessKey: 'fake-test-secret',
      fetch: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(request.method, 'GET', 'history reads only');
        const key = decodeURIComponent(new URL(request.url).pathname.replace(/^\/isolated\//, ''));
        const got = hidden.has(key) ? { status: 'missing' } : await store.get(key);
        if (got.status !== 'ok') return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { 'content-type': 'application/xml' } });
        return new Response(got.body, { status: 200, headers: { etag: '"t"', 'content-type': 'application/json', 'content-length': String(got.body.length) } });
      },
    },
  });
  const sites = () => ({ [SITE]: siteOf(SITE, memory), [OTHER]: siteOf(OTHER, otherMemory) });
  const start = () => startAdminHistory({ site: async (id) => sites()[id] ?? null, adminAlive: () => true, port: 0, adminOrigin: 'http://127.0.0.1:8099', log: () => {}, namesStore: (s) => observed(s.id === SITE ? memory : otherMemory) });
  const call = (method, rest, { query = {}, body = {}, siteId = SITE } = {}) => history.api({ method, rest, siteId, adminSession: 's', query: new URLSearchParams(query), body });

  before(async () => {
    history = await start();
  });
  after(() => history?.close());

  test('GET never writes: listing and single entries on an empty index', async () => {
    const mark = writeLog.length;
    const namesBefore = await bytesOf([NAMES_KEY]);
    const [status, page] = await call('GET', '/history/names');
    assert.equal(status, 200);
    assert.deepEqual(page, { versions: [], next: null, total: 0, maxNames: 1000, maxNameLength: NAME_MAX_LENGTH });
    const [, single] = await call('GET', `/history/${fx.releases.R1}`);
    assert.equal(single.entry.release, fx.releases.R1);
    await assert.rejects(call('GET', `/history/sr_${'e'.repeat(32)}`), (e) => e.status === 404 && e.code === 'HISTORY_NOT_PUBLISHED');
    await assert.rejects(call('GET', '/history/nope'), (e) => e.status === 400);
    await assert.rejects(call('GET', `/history/${fx.releases.R1}/name`), (e) => e.status === 404 && e.code === 'NOT_FOUND', 'no mutation on GET');
    assert.equal(writeLog.length, mark, 'no write by any GET');
    assert.deepEqual(await bytesOf([NAMES_KEY]), namesBefore);
  });

  test('name, rename, remove through the API; validation and conflicts; refs unchanged; restart keeps names', async () => {
    const r = fx.releases;
    const refs = await bytesOf(['refs/live.json', 'refs/preview.json']);
    const keysBefore = otherKeys();
    const others = await bytesOf(keysBefore);
    await assert.rejects(call('PUT', `/history/${r.R1}/name`, { body: { name: 'No revision stated' } }), (e) => e.status === 400 && e.code === 'BAD_REQUEST');
    await assert.rejects(call('PUT', `/history/${r.R1}/name`, { body: { name: '   ', expectedRevision: null } }), (e) => e.status === 400 && e.code === 'NAME_INVALID' && typeof e.extra.fields.name === 'string');
    await assert.rejects(call('PUT', `/history/${r.R1}/name`, { body: { name: 'x'.repeat(121), expectedRevision: null } }), (e) => e.code === 'NAME_INVALID');
    await assert.rejects(call('PUT', `/history/${r.R1}/name`, { body: { name: 'ok', expectedRevision: 'nv_bad' } }), (e) => e.status === 400);
    await assert.rejects(call('PUT', '/history/not-a-release/name', { body: { name: 'ok', expectedRevision: null } }), (e) => e.status === 400);

    const [, a] = await call('PUT', `/history/${r.R1}/name`, { body: { name: '  <img src=x onerror=alert(1)>  ', expectedRevision: null } });
    assert.equal(a.version.name, '<img src=x onerror=alert(1)>', 'trimmed, stored as plain text');
    const [, b] = await call('PUT', `/history/${r.R4b}/name`, { body: { name: 'Before redesign', expectedRevision: null } });
    const [, renamed] = await call('PUT', `/history/${r.R4b}/name`, { body: { name: 'Before the redesign', expectedRevision: b.version.revision } });
    assert.equal(renamed.version.name, 'Before the redesign');
    const conflict = await call('PUT', `/history/${r.R4b}/name`, { body: { name: 'Stale tab', expectedRevision: b.version.revision } }).catch((e) => e);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.code, 'NAME_CONFLICT');
    assert.equal(conflict.extra.currentRevision, renamed.version.revision);
    assert.equal(conflict.extra.current.name, 'Before the redesign');
    const [, listed] = await call('GET', '/history/names');
    assert.deepEqual(listed.versions.map((v) => v.name), ['Before the redesign', '<img src=x onerror=alert(1)>']);
    const [, removed] = await call('POST', `/history/${r.R1}/name/remove`, { body: { expectedRevision: a.version.revision } });
    assert.deepEqual(removed, { release: r.R1, removed: true });
    assert.equal((await call('GET', `/history/${r.R1}`))[1].entry.release, r.R1, 'the version itself is still in history');

    // Restart: a new admin history instance reads the same bucket object.
    await history.close();
    history = await start();
    const [, afterRestart] = await call('GET', '/history/names');
    assert.deepEqual(afterRestart.versions.map((v) => [v.release, v.name, v.revision]), [[r.R4b, 'Before the redesign', renamed.version.revision]]);

    assert.ok(writeLog.every((key) => key === NAMES_KEY), JSON.stringify(writeLog));
    assert.deepEqual(await bytesOf(['refs/live.json', 'refs/preview.json']), refs, 'live and preview refs unchanged');
    assert.deepEqual(otherKeys(), keysBefore);
    assert.deepEqual(await bytesOf(keysBefore), others);
    await call('POST', `/history/${r.R4b}/name/remove`, { body: { expectedRevision: renamed.version.revision } });
  });

  test('concurrent API renames of one version: one 200, one 409 (in-process queue + conditional write)', async () => {
    const r = fx.releases;
    const [, base] = await call('PUT', `/history/${r.R2}/name`, { body: { name: 'Base', expectedRevision: null } });
    const results = await Promise.allSettled(['One', 'Two', 'Three'].map((name) => call('PUT', `/history/${r.R2}/name`, { body: { name, expectedRevision: base.version.revision } })));
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
    assert.deepEqual(results.filter((x) => x.status === 'rejected').map((x) => x.reason.status), [409, 409]);
    const [, list] = await call('GET', '/history/names');
    const winner = results.find((x) => x.status === 'fulfilled').value[1].version;
    assert.deepEqual(list.versions.map((v) => [v.name, v.revision]), [[winner.name, winner.revision]]);
    await call('POST', `/history/${r.R2}/name/remove`, { body: { expectedRevision: winner.revision } });
  });

  test('cross-site: a release of one site cannot be named, read or removed through another site', async () => {
    const r = fx.releases;
    const [, mine] = await call('PUT', `/history/${r.R1}/name`, { body: { name: 'Site hist only', expectedRevision: null } });
    await assert.rejects(call('PUT', `/history/${r.R1}/name`, { siteId: OTHER, body: { name: 'Stolen', expectedRevision: null } }), (e) => e.status === 404 && e.code === 'HISTORY_NOT_PUBLISHED');
    await assert.rejects(call('POST', `/history/${r.R1}/name/remove`, { siteId: OTHER, body: { expectedRevision: mine.version.revision } }), (e) => e.status === 409 && e.extra.current === null, 'the other site has no such name');
    await assert.rejects(call('GET', `/history/${r.R1}`, { siteId: OTHER }), (e) => e.status === 404);
    assert.deepEqual((await call('GET', '/history/names', { siteId: OTHER }))[1].versions, []);
    assert.equal((await otherMemory.get(NAMES_KEY)).status, 'missing', 'nothing written to the other bucket');
    // A copy of this site's names object in the other site's bucket is refused, not shown.
    await otherMemory.putCreateOnly(NAMES_KEY, (await memory.get(NAMES_KEY)).body);
    await assert.rejects(call('GET', '/history/names', { siteId: OTHER }), (e) => e.status === 500 && e.code === 'NAMES_UNREADABLE');
    await assert.rejects(call('GET', '/history/names', { siteId: 'nobody' }), (e) => e.status === 404 && e.code === 'SITE_UNKNOWN');
    await call('POST', `/history/${r.R1}/name/remove`, { body: { expectedRevision: mine.version.revision } });
  });

  test('a named version whose stored files are missing: still listed, the availability check says so', async () => {
    const r = fx.releases;
    const [, named] = await call('PUT', `/history/${r.R1}/name`, { body: { name: 'Files missing', expectedRevision: null } });
    await history.close();
    for (const key of memory.keys()) if (key.startsWith('blobs/')) hidden.add(key);
    try {
      history = await start();
      assert.deepEqual((await call('GET', '/history/names'))[1].versions.map((v) => v.name), ['Files missing']);
      const [, check] = await call('POST', `/history/${r.R1}/check`);
      assert.notEqual(check.state, 'available');
      assert.ok(check.problems.some((p) => p.problem === 'missing' && p.object.startsWith('blobs/')), JSON.stringify(check.problems));
    } finally {
      hidden.clear();
      await history.close();
      history = await start();
    }
    await call('POST', `/history/${r.R1}/name/remove`, { body: { expectedRevision: named.version.revision } });
  });

  test('an unavailable named release stays listed from the index, reads fail truthfully, and its name can still be changed or removed', async () => {
    const r = fx.releases;
    const [, named] = await call('PUT', `/history/${r.R1}/name`, { body: { name: 'Will disappear', expectedRevision: null } });
    // A fresh admin instance (no cached records), with R1's site-release record gone from storage.
    await history.close();
    hidden.add(`site-releases/${r.R1}.json`);
    try {
      history = await start();
      const [, list] = await call('GET', '/history/names');
      assert.deepEqual(list.versions.map((v) => [v.release, v.name, v.liveFrom]), [[r.R1, 'Will disappear', TIMES.R1]], 'listed from the index without reading the chain');
      await assert.rejects(call('GET', `/history/${r.R1}`), (e) => e.status === 500 && e.code === 'HISTORY_UNAVAILABLE' && /can no longer be read/.test(e.message), 'a named version is never reported as "not published"');
      await assert.rejects(call('POST', `/history/${r.R1}/open`, { body: {} }), (e) => e.status >= 400, 'no grant for an unreadable version');
      const [, renamed] = await call('PUT', `/history/${r.R1}/name`, { body: { name: 'Unavailable now', expectedRevision: named.version.revision } });
      await call('POST', `/history/${r.R1}/name/remove`, { body: { expectedRevision: renamed.version.revision } });
      // A NEW name for an unprovable release is refused (not silently accepted).
      await assert.rejects(call('PUT', `/history/${r.R1}/name`, { body: { name: 'Again', expectedRevision: null } }), (e) => e.status === 404 && e.code === 'HISTORY_NOT_PUBLISHED');
    } finally {
      hidden.clear();
      await history.close();
      history = await start();
    }
  });
});
