// Scoped source updates through the real engine and the real drupal
// connector against the JSON:API emulator over HTTP.
//
// Every scenario compares the scoped result with a full sync of the SAME
// upstream state in a second, independent state directory: where IDs are
// deterministic the merged snapshot must be byte-identical to the full one.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readManifest, readSelection, snapshotDir } from '../../../dist/sources/snapshots.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { serveFakeDrupal } from './fake-drupal.js';
import { FakeDrupal, installed, makePng, removeDir, tempDir } from './helpers.js';
import { classify, nativeOf, scopedSite } from './scoped-fixture.js';

let registry;
const dirs = [];
const servers = [];
before(async () => {
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  assert.deepEqual(registry.problems, []);
});
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  await Promise.all(dirs.map(removeDir));
});

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** One emulator, two independent sites over it: `scoped` (the system under test) and `full` (the reference). */
async function setup({ count = 6, settings = {} } = {}) {
  const served = await serveFakeDrupal((base) => new FakeDrupal({ base }));
  servers.push(served);
  const articles = scopedSite(served.drupal, { count });
  const ledger = new HostLedger({ dir: null });
  const make = async (label) => {
    const dir = await tempDir(`scoped-${label}`);
    dirs.push(dir);
    const source = { id: 'articles', plugin: 'drupal', owns: ['/articles', '/es'], settings: { baseUrl: served.base, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }], ...settings }, operator: { allowPrivateHosts: ['127.0.0.1'] } };
    const site = makeSite({ dir, registry, sources: [source] });
    const sync = (extra = {}) => syncSource(site, 'articles', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, ...extra });
    return { site, sync, dir };
  };
  const scoped = await make('a');
  const full = await make('b');
  const run = async (fn) => {
    const m = served.drupal.mark();
    const result = await fn();
    return { result, traffic: classify(served.drupal.since(m)) };
  };
  return { drupal: served.drupal, articles, scoped, full, run };
}

/** A full sync of the same site and upstream state right after must find nothing new: the scoped merge IS the full result. */
async function sameAsFull(env, r) {
  const f = await env.scoped.sync();
  ok(f);
  assert.equal(f.snapshot, r.snapshot, 'a full sync of the same state selects the same snapshot');
  assert.equal(f.status, 'unchanged');
}

/**
 * Requested vs retained, explicitly: every requested item is read (readRequested), never retained; the read set is
 * readRequested ∪ readNotRequested; every listed item is either read or retained; `retained` items were NOT re-read.
 */
function assertScope(r, { requested, notRequested = undefined, retainedIncludes = [], retainedExcludes = [] }) {
  assert.deepEqual(r.scope.requested, [...requested].sort());
  assert.deepEqual([...r.scope.readRequested].sort(), [...requested].sort(), 'every requested item was read');
  for (const id of requested) assert.ok(!r.scope.retained.includes(id), `requested ${id} is never retained`);
  assert.deepEqual([...r.scope.readRequested, ...r.scope.readNotRequested.map((x) => x.nativeId)].sort(), r.scope.read.map((x) => x.nativeId).sort());
  assert.equal(r.scope.read.length + r.scope.retained.length, r.scope.listed, 'every listed item is either read or retained');
  if (notRequested !== undefined) assert.deepEqual(Object.fromEntries(r.scope.readNotRequested.map((x) => [x.nativeId, x.reasons])), notRequested);
  for (const id of retainedIncludes) assert.ok(r.scope.retained.includes(id), `${id} is retained (not re-read)`);
  for (const id of retainedExcludes) assert.ok(!r.scope.retained.includes(id), `${id} was read`);
}

const ok = (r) => assert.ok(r.status === 'selected' || r.status === 'unchanged', `${r.status} ${r.code}: ${r.message} ${JSON.stringify(r.diagnostics.filter((d) => d.severity === 'error'))}`);
const scopeOf = (ids) => ({ scope: { kind: 'items', nativeIds: ids } });
const readIds = (r) => r.scope.read.map((x) => x.nativeId).sort();
const selectionBytes = (site) => readFile(path.join(site.stateDir, 'sources', 'articles', 'selected.json'));

async function manifestOf(site, snapshot) {
  const { created_at: _c, ...rest } = await readManifest(site, 'articles', snapshot);
  return rest;
}

describe('W5 scoped update (engine + drupal connector)', () => {
  test('first sync is full (no baseline); a no-op scoped update reads only the requested page and keeps the identical snapshot', async () => {
    const { articles, scoped, full, run } = await setup();
    const target = nativeOf(articles[1].id);
    const first = await scoped.sync(scopeOf([target]));
    ok(first);
    assert.equal(first.scope.mode, 'full');
    assert.equal(first.scope.fallback.code, 'SCOPED_NO_BASELINE');
    assert.ok(JSON.parse(await readFile(path.join(snapshotDir(scoped.site, 'articles', first.snapshot), 'acquisition.json'), 'utf8')).items[target], 'acquisition record written');

    const noop = await run(() => scoped.sync(scopeOf([target])));
    ok(noop.result);
    assert.equal(noop.result.status, 'unchanged');
    assert.equal(noop.result.snapshot, first.snapshot, 'the same complete snapshot');
    assert.equal(noop.result.scope.mode, 'scoped');
    assert.deepEqual(readIds(noop.result), [target]);
    assertScope(noop.result, { requested: [target], notRequested: {} });
    assert.equal(noop.result.scope.retained.length, first.items.length - 1);
    ok(await full.sync());
    const ref = await run(() => full.sync());
    ok(ref.result);
    await sameAsFull({ scoped }, noop.result);
    assert.equal(noop.traffic.discovery, ref.traffic.discovery - 2, 'discovery is the same complete listing (the full sync also lists for the 2 list pages)');
    assert.ok(noop.traffic.page + noop.traffic.media < ref.traffic.page + ref.traffic.media, JSON.stringify({ scoped: noop.traffic, full: ref.traffic }));
    console.log(`# no-op: scoped ${JSON.stringify(noop.traffic)} vs full ${JSON.stringify(ref.traffic)}`);
  });

  test('title edit: requested page, its sibling translation and both lists are read; the merge equals the full sync; unrelated pages are retained', async () => {
    const { drupal, articles, scoped, full, run } = await setup();
    ok(await scoped.sync());
    ok(await full.sync());
    drupal.editArticle(articles[2].id, 'en', { title: 'Article 2, edited' });
    const target = nativeOf(articles[2].id);
    const a = await run(() => scoped.sync(scopeOf([target])));
    ok(a.result);
    assert.equal(a.result.scope.mode, 'scoped');
    assert.deepEqual(readIds(a.result), [target, nativeOf(articles[2].id, 'es'), 'list:en', 'list:es'].sort(), 'vid is shared by translations; the lists show member revisions');
    assert.deepEqual(Object.fromEntries(a.result.scope.read.map((r) => [r.nativeId, r.reasons])), { [target]: ['requested', 'revision-changed'], [nativeOf(articles[2].id, 'es')]: ['revision-changed'], 'list:en': ['revision-changed'], 'list:es': ['revision-changed'] });
    assertScope(a.result, { requested: [target], notRequested: { [nativeOf(articles[2].id, 'es')]: ['revision-changed'], 'list:en': ['revision-changed'], 'list:es': ['revision-changed'] }, retainedIncludes: [nativeOf(articles[0].id), nativeOf(articles[5].id, 'es')] });
    const b = await run(() => full.sync());
    ok(b.result);
    const items = (await manifestOf(scoped.site, a.result.snapshot)).items.map(({ page_id: _p, ...rest }) => rest);
    assert.deepEqual(items, (await manifestOf(full.site, b.result.snapshot)).items.map(({ page_id: _p, ...rest }) => rest), 'same items as an independent full sync (page IDs are per state directory)');
    await sameAsFull({ scoped }, a.result);
    // Without media evidence the re-read list pages download every member's lead image, so media traffic is not lower
    // (the integration worker supplies evidence from the freshness proofs; see the editor tests and the benchmark).
    assert.ok(a.traffic.page < b.traffic.page && a.traffic.media <= b.traffic.media, JSON.stringify({ scoped: a.traffic, full: b.traffic }));
    console.log(`# title edit: scoped ${JSON.stringify(a.traffic)} vs full ${JSON.stringify(b.traffic)}; media ${JSON.stringify(a.result.scope.media)}`);
  });

  test('image bytes replaced in place (same entity revision signal is not trusted): the requested page re-downloads and the change is detected', async () => {
    const { drupal, articles, scoped, full } = await setup();
    ok(await scoped.sync());
    ok(await full.sync());
    drupal.editFile(articles[0].file, { bytes: makePng(16, 16, () => [1, 2, 3], 0) });
    const target = nativeOf(articles[0].id);
    const a = await scoped.sync(scopeOf([target]));
    ok(a);
    assert.ok(a.scope.media.downloaded >= 1, 'no evidence: the requested page media are downloaded');
    await sameAsFull({ scoped }, a);
  });

  test('alias change: retained pages linking to the old path are re-read (links-to-changed-path); the merge equals the full sync', async () => {
    const { drupal, articles, scoped, full } = await setup({ count: 10 });
    ok(await scoped.sync());
    ok(await full.sync());
    // articles[4] links to articles[3]; articles[9] links to articles[8].
    drupal.editArticle(articles[3].id, 'en', { alias: '/articles/a-3-renamed' });
    drupal.editArticle(articles[3].id, 'en', {}); // (a second save: still one target)
    const a = await scoped.sync(scopeOf([nativeOf(articles[3].id)]));
    ok(a);
    const linker = a.scope.read.find((r) => r.nativeId === nativeOf(articles[4].id));
    assert.deepEqual(linker?.reasons, ['links-to-changed-path'], JSON.stringify(a.scope.read));
    assertScope(a, { requested: [nativeOf(articles[3].id)], retainedExcludes: [nativeOf(articles[4].id)], retainedIncludes: [nativeOf(articles[0].id)] });
    assert.ok(a.items.find((i) => i.native_id === nativeOf(articles[4].id)), 'the linking page stays');
    await sameAsFull({ scoped }, a);
  });

  test('a retained page that links to an updated page is reported as affected (never re-read, never selected)', async () => {
    const { drupal, articles, scoped } = await setup();
    ok(await scoped.sync());
    drupal.editArticle(articles[3].id, 'en', { body: '<p>New body of three.</p>' }); // articles[4] links to articles[3]
    const r = await scoped.sync(scopeOf([nativeOf(articles[3].id)]));
    ok(r);
    const linker = nativeOf(articles[4].id);
    assertScope(r, { requested: [nativeOf(articles[3].id)], retainedIncludes: [linker] });
    assert.deepEqual(r.scope.affected.find((a) => a.nativeId === linker)?.reasons, ['links-to-updated-page'], JSON.stringify(r.scope.affected));
  });

  test('a new article and an unpublished one: the new one is read, the unpublished one is absent (no inference from a partial read: discovery is complete)', async () => {
    const { drupal, articles, scoped, full } = await setup();
    ok(await scoped.sync());
    ok(await full.sync());
    const fresh = drupal.addArticle({ translations: { en: { title: 'Brand new', alias: '/articles/new', body: '<p>New.</p>' } } });
    drupal.editArticle(articles[5].id, 'en', { status: false });
    const a = await scoped.sync(scopeOf([nativeOf(articles[0].id)]));
    ok(a);
    assert.ok(a.scope.read.some((r) => r.nativeId === nativeOf(fresh) && r.reasons.includes('new')));
    assertScope(a, { requested: [nativeOf(articles[0].id)], retainedExcludes: [nativeOf(fresh)] });
    assert.deepEqual(a.scope.removed, [nativeOf(articles[5].id)]);
    await sameAsFull({ scoped }, a);
  });

  test('a same-revision edit of a NON-requested article is retained (reported retained, baseline content and observed kept); the next full sync picks it up', async () => {
    const { drupal, articles, scoped } = await setup();
    const base = await scoped.sync();
    ok(base);
    // A save without a new revision in the same second: the coarse revision signal does not move.
    const other = drupal.nodes.get(articles[1].id);
    other.translations.en.title = 'Article 1, edited in place';
    const a = await scoped.sync(scopeOf([nativeOf(articles[0].id)]));
    ok(a);
    // The generated lists show the title, and their revision covers it: they are re-read; the article itself is not.
    assert.deepEqual(readIds(a), [nativeOf(articles[0].id), 'list:en'].sort(), JSON.stringify(a.scope.read));
    assertScope(a, { requested: [nativeOf(articles[0].id)], notRequested: { 'list:en': ['revision-changed'] }, retainedIncludes: [nativeOf(articles[1].id)] });
    const before = base.items.find((i) => i.native_id === nativeOf(articles[1].id));
    const kept = a.items.find((i) => i.native_id === nativeOf(articles[1].id));
    assert.deepEqual(kept, before, 'revision, observed (raw-value hashes), locations and digest are the baseline ones');
    const fullNow = await scoped.sync();
    ok(fullNow);
    assert.notEqual(fullNow.items.find((i) => i.native_id === nativeOf(articles[1].id)).observed.title_sha256, before.observed.title_sha256, 'a full sync reads it');
  });

  test('two concurrent scoped updates: the second loses the compare-and-set (SCOPED_BASELINE_CHANGED), nothing is selected; a retry keeps both changes', async () => {
    const { drupal, articles, scoped, full } = await setup();
    ok(await scoped.sync());
    drupal.editArticle(articles[0].id, 'en', { body: '<p>Changed A.</p>' });
    drupal.editArticle(articles[3].id, 'en', { body: '<p>Changed B.</p>' });
    let release;
    const gate = new Promise((r) => (release = r));
    const slow = scoped.sync({ ...scopeOf([nativeOf(articles[0].id)]), hooks: { beforeSelect: () => gate } });
    // Wait until the first job is staged, then let a second one select first.
    await new Promise((r) => setTimeout(r, 300));
    const fast = await scoped.sync(scopeOf([nativeOf(articles[3].id)]));
    ok(fast);
    const selectedAfterFast = await selectionBytes(scoped.site);
    release();
    const lost = await slow;
    assert.equal(lost.status, 'not-selected');
    assert.equal(lost.code, 'SCOPED_BASELINE_CHANGED');
    assert.deepEqual(await selectionBytes(scoped.site), selectedAfterFast, 'selected.json untouched by the loser');
    const retry = await scoped.sync(scopeOf([nativeOf(articles[0].id)]));
    ok(retry);
    await sameAsFull({ scoped }, retry);
    void full;
  });

  test('fallbacks: unrecorded baseline, corrupt baseline file, changed configuration and an invalid request read every item and say why', async () => {
    const { articles, scoped } = await setup();
    const first = await scoped.sync();
    ok(first);
    const target = nativeOf(articles[0].id);
    const dir = snapshotDir(scoped.site, 'articles', first.snapshot);

    await rm(path.join(dir, 'acquisition.json'));
    const a = await scoped.sync(scopeOf([target]));
    ok(a);
    assert.equal(a.scope.fallback.code, 'SCOPED_BASELINE_NO_RECORD');
    assert.equal(a.scope.retained.length, 0);
    assert.ok(JSON.parse(await readFile(path.join(dir, 'acquisition.json'), 'utf8')), 'the unchanged sync recorded one');
    const b = await scoped.sync(scopeOf([target]));
    ok(b);
    assert.equal(b.scope.mode, 'scoped');

    const victim = first.items.find((i) => i.native_id === nativeOf(articles[4].id)).document;
    const file = path.join(dir, 'files', ...victim.split('/'));
    const original = await readFile(file);
    // A snapshot file is a read-only link of its object (F2): tampering replaces the name, as any writer must.
    await rm(file);
    await writeFile(file, 'tampered');
    try {
      const c = await scoped.sync(scopeOf([target]));
      ok(c);
      assert.equal(c.scope.fallback.code, 'SCOPED_BASELINE_CORRUPT');
      assert.equal(c.snapshot, first.snapshot, 'every item read: the correct snapshot');
      assert.equal(c.scope.retained.length, 0);
    } finally {
      await rm(file);
      await writeFile(file, original);
    }

    const d = await scoped.sync(scopeOf([]));
    assert.equal(d.scope.fallback.code, 'SCOPED_REQUEST_INVALID');
    ok(d);
  });

  test('another account (credential values changed, same variable names) makes the baseline incompatible', async () => {
    const { articles, scoped } = await setup();
    const first = await scoped.sync();
    ok(first);
    const file = path.join(snapshotDir(scoped.site, 'articles', first.snapshot), 'acquisition.json');
    const record = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(record.access, 'anonymous');
    await writeFile(file, JSON.stringify({ ...record, access: 'ac_00000000000000000000000000000000' }));
    const r = await scoped.sync(scopeOf([nativeOf(articles[0].id)]));
    ok(r);
    assert.equal(r.scope.fallback.code, 'SCOPED_BASELINE_INCOMPATIBLE');
    assert.match(r.scope.fallback.message, /credentials/);
    const { accessPrincipal } = await import('../../../dist/sources/scoped.js');
    const one = await accessPrincipal(scoped.site.stateDir, 'drupal', { username: 'u', password: 'p1' });
    assert.equal(await accessPrincipal(scoped.site.stateDir, 'drupal', { username: 'u', password: 'p1' }), one, 'stable');
    assert.notEqual(await accessPrincipal(scoped.site.stateDir, 'drupal', { username: 'u', password: 'p2' }), one, 'a rotated password differs');
    assert.ok(!one.includes('p1'));
  });

  test('a configuration change makes the baseline incompatible', async () => {
    const { articles, scoped } = await setup();
    ok(await scoped.sync());
    const changed = { ...scoped.site, sources: scoped.site.sources.map((s) => ({ ...s, configDigest: `sha256:${'0'.repeat(64)}` })) };
    const r = await syncSource(changed, 'articles', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, ...scopeOf([nativeOf(articles[0].id)]) });
    assert.equal(r.scope.fallback.code, 'SCOPED_BASELINE_INCOMPATIBLE');
  });

  test('a read error in a scoped update rejects it; selected.json and the baseline stay byte-identical', async () => {
    const { drupal, articles, scoped } = await setup();
    const first = await scoped.sync();
    ok(first);
    drupal.editArticle(articles[0].id, 'en', { title: 'New title' });
    const before = await selectionBytes(scoped.site);
    drupal.fault = (url) => (url.pathname.includes(articles[0].id) ? new Response('boom', { status: 503 }) : null);
    try {
      const r = await scoped.sync(scopeOf([nativeOf(articles[0].id)]));
      assert.ok(r.status === 'rejected' || r.status === 'failed', r.status);
      assert.ok(!r.accepted);
    } finally {
      drupal.fault = null;
    }
    assert.deepEqual(await selectionBytes(scoped.site), before);
    assert.equal((await readSelection(scoped.site, 'articles')).snapshot, first.snapshot);
  });

  test('media evidence is DISABLED: bytes attested by the caller are never kept; the requested page downloads them', async () => {
    const { drupal, articles, scoped } = await setup();
    const first = await scoped.sync();
    ok(first);
    drupal.editArticle(articles[0].id, 'en', { title: 'Retitled' });
    const target = nativeOf(articles[0].id);
    const item = first.items.find((i) => i.native_id === target);
    const files = JSON.parse(item.observed.files);
    const pathOf = (name) => path.posix.normalize(path.posix.join(path.posix.dirname(item.document), name));
    const bytes = drupal.files.get(articles[0].file).bytes;
    const good = files.map(([, , name]) => ({ path: pathOf(name), sha256: sha(bytes) })); // matches the snapshot's digest
    const a = await scoped.sync({ ...scopeOf([target]), mediaEvidence: good });
    ok(a);
    assert.equal(a.scope.mode, 'scoped');
    assert.equal(a.scope.media.reusedEvidence, 0, JSON.stringify(a.scope.media));
    assert.ok(a.scope.media.downloaded >= 1, 'the requested page downloads its image');
  });

  // ---- media evidence (integration only): what it proves and where it does not reach (W5 follow-up item 5)
  describe('media evidence', () => {
    const fileShaOf = (drupal, article) => sha(drupal.files.get(article.file).bytes);
    const evidenceFor = (result, article, digest) => {
      const item = result.items.find((i) => i.native_id === nativeOf(article.id));
      return JSON.parse(item.observed.files).map(([, , name]) => ({ path: path.posix.normalize(path.posix.join(path.posix.dirname(item.document), name)), sha256: digest }));
    };
    const storedSha = async (site, r, article) => {
      const item = r.items.find((i) => i.native_id === nativeOf(article.id));
      const name = JSON.parse(item.observed.files)[0][2];
      const p = path.posix.normalize(path.posix.join(path.posix.dirname(item.document), name));
      return sha(await readFile(path.join(snapshotDir(site, 'articles', r.snapshot), 'files', ...p.split('/'))));
    };
    // Bytes overwritten in place: same size, same file `changed`, so the connector's handle and every revision signal are unchanged.
    const overwrite = (drupal, article, seed) => {
      const file = drupal.files.get(article.file);
      const next = makePng(16, 16, (x, y) => [(x * seed) % 256, (y + seed) % 256, seed % 256], 0);
      assert.equal(next.byteLength, file.bytes.byteLength);
      file.bytes = Buffer.from(next);
      return sha(next);
    };

    test('evidence naming the CURRENT bytes (≠ the snapshot) is never used: the requested page downloads them', async () => {
      const { drupal, articles, scoped } = await setup();
      const base = await scoped.sync();
      ok(base);
      const now = overwrite(drupal, articles[0], 7);
      const r = await scoped.sync({ ...scopeOf([nativeOf(articles[0].id)]), mediaEvidence: evidenceFor(base, articles[0], now) });
      ok(r);
      assert.equal(r.scope.media.reusedEvidence, 0);
      assert.equal(await storedSha(scoped.site, r, articles[0]), now, 'the new bytes are stored');
    });

    test('in a scoped update, evidence for requested AND non-requested read pages is ignored: both download', async () => {
      const { drupal, articles, scoped } = await setup();
      const base = await scoped.sync();
      ok(base);
      drupal.editArticle(articles[0].id, 'en', { title: 'Requested, edited' });
      drupal.editArticle(articles[1].id, 'en', { title: 'Not requested, edited' }); // read: its revision moved
      const evidence = [...evidenceFor(base, articles[0], fileShaOf(drupal, articles[0])), ...evidenceFor(base, articles[1], fileShaOf(drupal, articles[1]))];
      const r = await scoped.sync({ ...scopeOf([nativeOf(articles[0].id)]), mediaEvidence: evidence });
      ok(r);
      assertScope(r, { requested: [nativeOf(articles[0].id)] });
      assert.ok(r.scope.readNotRequested.some((x) => x.nativeId === nativeOf(articles[1].id)));
      assert.equal(r.scope.media.reusedEvidence, 0, `no image is kept on evidence (${JSON.stringify(r.scope.media)})`);
      assert.ok(r.scope.media.downloaded >= 2, 'both read pages download their images');
    });

    test('in-place overwrite (same size, same changed) of a REQUESTED page: always downloaded (no evidence) or caught by evidence', async () => {
      const { drupal, articles, scoped } = await setup();
      ok(await scoped.sync());
      const now = overwrite(drupal, articles[0], 9);
      const r = await scoped.sync(scopeOf([nativeOf(articles[0].id)]));
      ok(r);
      assert.equal(await storedSha(scoped.site, r, articles[0]), now);
      assertScope(r, { requested: [nativeOf(articles[0].id)] });
    });

    test('evidence for a page that is not bound afterwards is IGNORED (engine-enforced): the full-sync fallback downloads the current bytes', async () => {
      const { drupal, articles, scoped } = await setup();
      const base = await scoped.sync();
      ok(base);
      const before = fileShaOf(drupal, articles[1]);
      const stale = evidenceFor(base, articles[1], before); // the worker's P1 proof, read BEFORE the overwrite below
      const now = overwrite(drupal, articles[1], 11);
      // The full-sync fallback (no acquisition record) with that evidence: articles[1] is read (not requested), its
      // image is NOT downloaded because the attested digest equals the snapshot's.
      await rm(path.join(snapshotDir(scoped.site, 'articles', base.snapshot), 'acquisition.json'));
      const withEvidence = await scoped.sync({ ...scopeOf([nativeOf(articles[0].id)]), mediaEvidence: stale });
      ok(withEvidence);
      assert.equal(withEvidence.scope.fallback.code, 'SCOPED_BASELINE_NO_RECORD');
      assert.ok(withEvidence.scope.readNotRequested.some((x) => x.nativeId === nativeOf(articles[1].id)), 'read, not requested');
      assert.equal(withEvidence.scope.media.reusedEvidence, 0, 'no evidence is used in a full read');
      assert.equal(await storedSha(scoped.site, withEvidence, articles[1]), now, 'the current bytes, not the attested old ones');
      assert.notEqual(now, before);
    });
  });
});
