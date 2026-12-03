// google-drive-markdown with the engine's item cache (SessionContext.openItemCache) and level-batched
// listing: request counts per scenario against the fake Drive, and that every scan still reads exactly
// what a cold scan without cache reads (same items, revisions, fingerprints and bytes).
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { withTimings } from '../../../dist/observability/timings.js';
import { itemCacheRoot, namespaceOf, openItemCache } from '../../../dist/sources/item-cache.js';
import { DriveTree, FOLDER_MIME, PNG, googleError, makeOp, makeServiceAccount, openSession, page, readPage, scanAll } from './helpers.js';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-gdm-cache-'));
after(() => rmSync(stateDir, { recursive: true, force: true }));

let sources = 0;
/** An item cache capability as the engine gives it, for one source and access principal. */
function engineCache(access = 'ac_test') {
  const versions = { packageVersion: '0.1.0', normalizationVersion: 'google-drive-markdown/1' };
  const scope = { stateDir, sourceId: `lessons-${(sources += 1)}`, plugin: 'google-drive-markdown', ...versions, configDigest: 'cfg', access };
  return { scope, open: (version) => openItemCache(scope, version, () => false) };
}

/** Three levels: the root, two folders, one nested folder; seven pages and an image. */
const lessons = () => new DriveTree({
  'index.md': page('home', 'Home', '![Road](images/road.png)'),
  'images/road.png': PNG,
  'basics/signs.md': page('signs', 'Signs'),
  'basics/lights.md': page('lights', 'Lights'),
  'basics/rules/speed.md': page('speed', 'Speed'),
  'basics/rules/parking.md': page('parking', 'Parking'),
  'advanced/night.md': page('night', 'Night'),
  'advanced/rain.md': page('rain', 'Rain'),
});

/** One scan of `tree` with `cache` (or none); the items, the scan handle and Drive requests by kind. */
async function scan(tree, cache, extra = {}) {
  const { session, drive } = await openSession({ tree, ...(cache ? { openItemCache: cache.open } : {}), ...extra });
  const { op, logs } = makeOp(drive.fetch);
  let report;
  const { handle, items } = await withTimings('test', () => scanAll(session, op), (r) => (report = r));
  return { session, op, handle, items, counts: drive.counts(), drive, logs, totals: report.totals };
}

/** What a scan yields, comparable across scans: native ID → [revision, fingerprint]. */
const listed = (items) => Object.fromEntries(items.map((i) => [i.nativeId, [i.revision, i.fingerprint]]).sort());

describe('google-drive-markdown: level-batched listing', () => {
  test('a cold scan lists one query per tree level, not one per folder', async () => {
    const { counts, items } = await scan(lessons(), null);
    // token, root metadata, 3 levels (root; basics, advanced, images; rules), every Markdown file downloaded.
    assert.deepEqual(counts, { token: 1, metadata: 1, list: 3, download: 7 });
    assert.equal(items.length, 7);
  });

  test('query splitting (Google refusing more than 2 folders per query) and one-file pages list the same tree', async () => {
    const tree = lessons();
    const reference = await scan(tree, null);
    tree.maxQueryParents = 2;
    tree.listPageSize = 1;
    const split = await scan(tree, null);
    assert.deepEqual(listed(split.items), listed(reference.items));
    // Level 1 holds three folders: refused once, then halves of 2 and 1; every file is its own page.
    assert.ok(split.counts.list > reference.counts.list, `${split.counts.list} list requests`);
    const refused = split.drive.requests.filter((r) => (new URL(r.url).searchParams.get('q') ?? '').split(' in parents').length - 1 > 2);
    assert.equal(refused.length, 1, 'only the first query of the level is refused, then it is split');
  });

  test('a shared drive is listed with corpora=drive and its driveId; My Drive with corpora=user (the fake asserts both)', async () => {
    const shared = lessons();
    shared.files[shared.root].driveId = 'sharedDrive0000000001';
    const a = await scan(shared, null);
    const b = await scan(lessons(), null);
    assert.equal(a.items.length, 7);
    assert.equal(b.items.length, 7);
    const corpora = (drive) => new Set(drive.requests.filter((r) => r.url.includes('/files?')).map((r) => new URL(r.url).searchParams.get('corpora')));
    assert.deepEqual([...corpora(a.drive)], ['drive']);
    assert.deepEqual([...corpora(b.drive)], ['user']);
  });
});

describe('google-drive-markdown: item cache and warm listing', () => {
  test('first scan fills the cache; an unchanged tree then needs one listing query and no download', async () => {
    const tree = lessons();
    const cache = engineCache();
    const cold = await scan(tree, cache);
    assert.equal(cold.totals['source-cache.write'], 9, 'seven pages, the folder list and the check records\' salt');
    const warm = await scan(tree, cache);
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1, download: 0 });
    assert.equal(warm.totals['source-cache.hit'], 9);
    assert.deepEqual(listed(warm.items), listed(cold.items));
    assert.ok(warm.logs.some((l) => l.includes('7 Markdown file(s) unchanged from the cache') && l.includes('warm listing of 5 folder(s)')));
    // readPage serves the cached bytes like downloaded ones.
    const signs = await readPage(warm.session, warm.handle, warm.items.find((i) => i.nativeId === 'signs'), warm.op);
    assert.equal(Buffer.from(signs.markdown).toString('utf8'), page('signs', 'Signs'));
  });

  test('one edit: four requests (token, root, one listing, one download)', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    tree.set('basics/rules/speed.md', page('speed', 'Speed', 'Edited.'));
    const warm = await scan(tree, cache);
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1, download: 1 });
    assert.deepEqual(listed(warm.items), listed((await scan(tree, null)).items));
  });

  test('five edits: five downloads, still one listing query', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    const edited = ['index.md', 'basics/signs.md', 'basics/rules/parking.md', 'advanced/night.md', 'advanced/rain.md'];
    for (const p of edited) tree.set(p, `${tree.files[tree.idOf(p)].bytes}\nEdited.\n`);
    const warm = await scan(tree, cache);
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1, download: 5 });
    assert.deepEqual(listed(warm.items), listed((await scan(tree, null)).items));
  });

  test('a rename and a move: no download, new paths and fingerprints from this listing', async () => {
    const tree = lessons();
    const cache = engineCache();
    const cold = await scan(tree, cache);
    tree.files[tree.idOf('basics/signs.md')].name = 'road-signs.md';
    tree.files[tree.idOf('advanced/rain.md')].parents = [tree.idOf('basics/rules')];
    const warm = await scan(tree, cache);
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1, download: 0 });
    assert.deepEqual(listed(warm.items), listed((await scan(tree, null)).items));
    const before = listed(cold.items);
    const now = listed(warm.items);
    assert.notEqual(now.signs[1], before.signs[1], 'the renamed page has a new fingerprint');
    assert.notEqual(now.rain[1], before.rain[1], 'the moved page has a new fingerprint');
    assert.equal(now.lights[1], before.lights[1]);
    const rain = await readPage(warm.session, warm.handle, warm.items.find((i) => i.nativeId === 'rain'), warm.op);
    assert.equal(rain.document, 'basics/rules/rain.md');
  });

  test('a new file and a deleted file: one download, the deleted page is gone', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    tree.add('advanced/fog.md', page('fog', 'Fog'));
    tree.trash('basics/lights.md');
    const warm = await scan(tree, cache);
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1, download: 1 });
    assert.deepEqual(warm.items.map((i) => i.nativeId).sort(), ['fog', 'home', 'night', 'parking', 'rain', 'signs', 'speed']);
  });

  test('a new nested folder is listed level by level; a folder moved inside the tree keeps its pages, one moved out loses them', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    tree.add('advanced/winter/ice/black-ice.md', page('black-ice', 'Black ice'));
    const nested = await scan(tree, cache);
    // The warm query, then the new folder `winter`, then its new folder `ice`.
    assert.deepEqual(nested.counts, { token: 1, metadata: 1, list: 3, download: 1 });
    assert.ok(nested.items.some((i) => i.nativeId === 'black-ice'));

    const rules = tree.idOf('basics/rules');
    tree.files[rules].parents = [tree.idOf('advanced')]; // moved inside the tree
    tree.files.outsideFolder00000001 = { name: 'Elsewhere', mimeType: FOLDER_MIME, parents: [] }; // not below the root
    tree.files[tree.idOf('advanced/winter')].parents = ['outsideFolder00000001']; // moved out of the tree
    const moved = await scan(tree, cache);
    assert.deepEqual(moved.counts, { token: 1, metadata: 1, list: 1, download: 0 });
    assert.deepEqual(listed(moved.items), listed((await scan(tree, null)).items));
    assert.ok(!moved.items.some((i) => i.nativeId === 'black-ice'), 'the pages of a folder moved out of the tree are dropped');
    const speed = await readPage(moved.session, moved.handle, moved.items.find((i) => i.nativeId === 'speed'), moved.op);
    assert.equal(speed.document, 'advanced/rules/speed.md');
  });

  test('a known folder deleted from Drive (404 for the warm query) falls back to the cold listing', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    const rules = tree.idOf('basics/rules');
    for (const [id, f] of Object.entries(tree.files)) if (id === rules || f.parents.includes(rules)) delete tree.files[id];
    const warm = await scan(tree, cache);
    // The refused warm query, then the cold listing of the two levels left.
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1 + 2, download: 0 });
    assert.ok(warm.logs.some((l) => l.includes('warm-fallback listing')));
    assert.deepEqual(warm.items.map((i) => i.nativeId).sort(), ['home', 'lights', 'night', 'rain', 'signs']);
  });

  test('an access failure of the warm query fails the scan; the cache never stands in for it', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    tree.fail.push((req) => (req.url.includes('/files?') ? googleError(403, 'forbidden') : undefined));
    await assert.rejects(scan(tree, cache), (error) => error.code === 'SOURCE_FORBIDDEN');
  });

  test('an image change re-fingerprints the pages that refer to it, without downloading their Markdown', async () => {
    const tree = lessons();
    const cache = engineCache();
    const cold = await scan(tree, cache);
    tree.set('images/road.png', Buffer.concat([Buffer.from(PNG), Buffer.from([0])]));
    const warm = await scan(tree, cache);
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1, download: 0 });
    assert.notEqual(listed(warm.items).home[1], listed(cold.items).home[1]);
    assert.equal(listed(warm.items).signs[1], listed(cold.items).signs[1]);
  });

  test('an unsettled file is never cached: it is downloaded (and retried) in every scan until it settles', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    const id = tree.set('advanced/night.md', page('night', 'Night', 'Being saved.'));
    tree.files[id].sha256 = '0'.repeat(64); // the listing and the bytes disagree, whatever is read again
    for (let i = 0; i < 2; i += 1) {
      const warm = await scan(tree, cache);
      assert.equal(warm.counts.download, 3, 'three attempts');
      assert.equal(warm.items.find((x) => x.nativeId === 'night').fingerprint, null);
    }
    tree.files[id].sha256 = undefined;
    const settled = await scan(tree, cache);
    assert.equal(settled.counts.download, 1);
    assert.equal((await scan(tree, cache)).counts.download, 0, 'cached once settled');
  });

  test('a corrupted cache entry is removed and the file downloaded', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    const dir = path.join(itemCacheRoot(stateDir, cache.scope.sourceId), namespaceOf(cache.scope, 'gdm-markdown-1'));
    const files = (await readdir(dir)).filter((f) => f.endsWith('.entry'));
    let corrupted = 0;
    for (const f of files) {
      const raw = await readFile(path.join(dir, f));
      if (!raw.includes('id: lights')) continue;
      raw[raw.length - 2] ^= 1; // one flipped bit in the bytes
      await writeFile(path.join(dir, f), raw);
      corrupted += 1;
    }
    assert.equal(corrupted, 1);
    const warm = await scan(tree, cache);
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1, download: 1 });
    assert.equal(warm.totals['source-cache.corrupt'], 1);
    assert.deepEqual(listed(warm.items), listed((await scan(tree, null)).items));
  });

  test('a file without a Drive sha256Checksum is downloaded in every scan', async () => {
    const tree = lessons();
    tree.files[tree.idOf('basics/signs.md')].sha256 = null;
    const cache = engineCache();
    await scan(tree, cache);
    const warm = await scan(tree, cache);
    assert.deepEqual(warm.counts, { token: 1, metadata: 1, list: 1, download: 1 });
  });

  test('other credentials (another access principal) start with an empty cache: everything is downloaded again', async () => {
    const tree = lessons();
    const first = engineCache('ac_first');
    await scan(tree, first);
    const rotated = { scope: { ...first.scope, access: 'ac_rotated' } };
    rotated.open = (version) => openItemCache(rotated.scope, version, () => false);
    const again = await scan(tree, rotated, { sa: makeServiceAccount() });
    assert.equal(again.counts.download, 7);
    assert.equal(again.counts.list, 3, 'no warm listing either');
    const entries = await readdir(itemCacheRoot(stateDir, first.scope.sourceId));
    assert.deepEqual(entries, [namespaceOf(rotated.scope, 'gdm-markdown-1')], 'the namespace of the old credentials is removed');
  });

  test('a downloaded page that carries a credential is not cached and has no fingerprint (it cannot be kept unread)', async () => {
    const sa = makeServiceAccount();
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache, { sa });
    tree.set('advanced/rain.md', page('rain', 'Rain', `Key: ${sa.key.private_key_id}`));
    const warm = await scan(tree, cache, { sa });
    const rain = warm.items.find((i) => i.nativeId === 'rain');
    assert.equal(rain.fingerprint, null);
    const result = await warm.session.readPage({ scanId: warm.handle.scanId, nativeId: 'rain', pageId: 'rain', expectedRevision: rain.revision }, warm.op);
    assert.equal(result.kind, 'error');
    assert.equal(result.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
    assert.equal((await scan(tree, cache, { sa })).counts.download, 1, 'downloaded again, never served from the cache');
  });

  test('a cache hit is checked against the CURRENT secrets: a page carrying this session\'s new access token has no fingerprint', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    // An entry stored by an earlier session, under the same scope: the page carries the access token the fake
    // issues to the next session (`…-token-1-…`, one per fake Drive), which was no secret of the earlier one.
    const token = `ya29.fixture-drive-token-1-${'x'.repeat(20)}`;
    const id = tree.set('advanced/night.md', page('night', 'Night', `Pasted: ${token}`));
    const meta = tree.meta(id);
    const stored = await cache.open('gdm-markdown-1').put(id, tree.files[id].bytes, {
      nativeId: 'night', sha256: meta.sha256Checksum, md5: meta.md5Checksum, headRevision: meta.headRevisionId, size: Number(meta.size),
    });
    assert.equal(stored, true);
    const warm = await scan(tree, cache);
    assert.equal(warm.counts.download, 0, 'served from the cache');
    const night = warm.items.find((i) => i.nativeId === 'night');
    assert.equal(night.fingerprint, null, 'never confirmable unread');
    const result = await warm.session.readPage({ scanId: warm.handle.scanId, nativeId: 'night', pageId: 'night', expectedRevision: night.revision }, warm.op);
    assert.equal(result.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  });

  test('the folder list is a folder record: hidden and native items stay skipped in a warm scan', async () => {
    const tree = lessons();
    tree.add('.obsidian/workspace.md', page('hidden', 'Hidden'));
    tree.add('advanced/notes', { mimeType: 'application/vnd.google-apps.document' });
    tree.add('basics/link', { mimeType: 'application/vnd.google-apps.shortcut' });
    tree.add('empty', { mimeType: FOLDER_MIME });
    const cache = engineCache();
    const cold = await scan(tree, cache);
    const warm = await scan(tree, cache);
    assert.deepEqual(listed(warm.items), listed(cold.items));
    assert.ok(!warm.items.some((i) => i.nativeId === 'hidden'));
    assert.ok(warm.logs.some((l) => l.includes('Google-native file')));
    assert.ok(warm.logs.some((l) => l.includes('shortcuts are not followed')));
  });

  test('duplicate names stay refused in a warm scan', async () => {
    const tree = lessons();
    const cache = engineCache();
    await scan(tree, cache);
    tree.add('basics/signs.md', page('signs-2', 'Signs again'));
    await assert.rejects(scan(tree, cache), (error) => error.code === 'SOURCE_UNSUPPORTED' && /same name/.test(error.message));
  });
});
