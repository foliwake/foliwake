// The drupal connector through the real engine: registry (installed package
// + foliwake.plugins.json), coordinator sync and connection check, the
// engine's approved fetch (address policy, operator allowlist) and the
// shared host rate ledger, against the JSON:API emulator served over HTTP
// on 127.0.0.1. Selection, unchanged resync, a media-only change detected
// through dependencies, an unsupported element rejecting the snapshot
// (previous selection kept), throttling through the ledger.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { checkSourceConnection, syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { readSelection } from '../../../dist/sources/snapshots.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { serveFakeDrupal } from './fake-drupal.js';
import { FakeDrupal, PNG, installed, makePng, removeDir, smallSite, tempDir } from './helpers.js';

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

async function setup({ allow = true } = {}) {
  const served = await serveFakeDrupal((base) => new FakeDrupal({ base }));
  servers.push(served);
  const site = smallSite(served.drupal);
  const dir = await tempDir('sync');
  dirs.push(dir);
  const source = {
    id: 'articles',
    plugin: 'drupal',
    owns: ['/articles', '/es'],
    settings: { baseUrl: served.base, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] },
    ...(allow ? { operator: { allowPrivateHosts: ['127.0.0.1'] } } : {}),
  };
  const sourceSite = makeSite({ dir, registry, sources: [source] });
  const ledger = new HostLedger({ dir: null });
  const sync = (extra = {}) => syncSource(sourceSite, 'articles', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, ...extra });
  return { ...site, served, dir, sourceSite, sync, ledger };
}
const digests = (result) => new Map(result.items.map((i) => [i.document, i.digest]));

describe('sync through the engine', () => {
  test('selected → unchanged → a media-only change updates exactly the affected pages; page ids kept', async () => {
    const { drupal, media, sync } = await setup();
    const first = await sync();
    assert.equal(first.status, 'selected', `${first.code}: ${first.message} ${JSON.stringify(first.diagnostics)}`);
    assert.equal(first.binding, `${drupal.base}#node--article`);
    assert.equal(first.consistency, 'observed-current');
    assert.deepEqual(first.items.map((i) => i.document).sort(), ['en/list.md', 'en/node-11.md', 'en/node-12.md', 'es/list.md', 'es/node-11.md']);
    assert.deepEqual(first.items.map((i) => i.path).sort(), ['/articles', '/articles/carrots', '/articles/grow-herbs', '/es/articles', '/es/articles/cultiva-hierbas']);
    assert.ok(first.items.every((i) => /-[0-9a-f]{12}$/.test(i.page_id)), 'namespaced page ids');

    const m1 = drupal.mark();
    const second = await sync();
    assert.equal(second.status, 'unchanged', `${second.code}: ${second.message}`);
    assert.equal(second.snapshot, first.snapshot);
    const idle = drupal.since(m1).length;

    // The editor replaces the picture of the en media item; the article node itself is untouched.
    const nodeVid = drupal.nodes.get([...drupal.nodes.keys()][0]).vid;
    drupal.editMedia(media, 'en', { file: drupal.addFile({ filename: 'new.png', mime: 'image/png', bytes: PNG }), alt: 'New picture' });
    const third = await sync();
    assert.equal(third.status, 'selected', `${third.code}: ${third.message} ${JSON.stringify(third.diagnostics)}`);
    assert.equal(drupal.nodes.get([...drupal.nodes.keys()][0]).vid, nodeVid);
    const before = digests(first);
    const changed = third.items.filter((i) => before.get(i.document) !== i.digest).map((i) => i.document).sort();
    assert.deepEqual(changed, ['en/list.md', 'en/node-11.md'], 'the article and the list that show the picture');
    assert.deepEqual(third.items.map((i) => [i.native_id, i.page_id]).sort(), first.items.map((i) => [i.native_id, i.page_id]).sort());
    console.log(`# drupal emulator traffic: unchanged resync ${idle} requests for ${first.items.length} pages`);
  });

  test('item 5: a file replaced by different bytes of the SAME size, without any Drupal entity save, is detected (new digest, new snapshot)', async () => {
    // Stored (uncompressed) PNGs: the size depends only on the dimensions, so these two differ in pixels, not in length.
    const stored = (rgb) => makePng(8, 8, () => rgb, 0);
    const { drupal, first, sync } = await setup();
    const a = stored([10, 20, 30]);
    const b = stored([200, 20, 30]);
    assert.equal(a.length, b.length);
    assert.notDeepEqual(a, b);
    const file = drupal.addFile({ filename: 'same.png', mime: 'image/png', bytes: a });
    const media = drupal.addMedia({ en: { file, alt: 'Same size' } });
    drupal.nodes.get(first).media = media; // node now shows this image (one node edit, before the first sync)
    drupal.editArticle(first, 'en', {});
    const one = await sync();
    assert.equal(one.status, 'selected', `${one.code}: ${one.message} ${JSON.stringify(one.diagnostics)}`);
    const revisions = Object.fromEntries(one.items.map((i) => [i.document, i.revision]));
    // Replace the bytes in place: no entity save, so node, media and file metadata (changed, size) are all identical.
    const record = drupal.files.get(file);
    const changedBefore = record.changed;
    record.bytes = Buffer.from(b);
    assert.equal(record.changed, changedBefore);
    const two = await sync();
    assert.equal(two.status, 'selected', `must not be "unchanged": ${two.code}: ${two.message}`);
    assert.notEqual(two.snapshot, one.snapshot);
    const before = digests(one);
    const changed = two.items.filter((i) => before.get(i.document) !== i.digest).map((i) => i.document).sort();
    const nid = drupal.nodes.get(first).nid;
    // The media item has no es translation, so the es article shows the same file too.
    assert.deepEqual(changed, ['en/list.md', `en/node-${nid}.md`, 'es/list.md', `es/node-${nid}.md`], 'every page showing the image gets a new digest');
    for (const i of two.items) assert.equal(i.revision, revisions[i.document], 'the Drupal revisions did not change — the bytes alone were detected');
    const three = await sync();
    assert.equal(three.status, 'unchanged', 'and a further sync without changes is unchanged');
  });

  test('a media save DURING the image download (same-length new bytes + new alt) never selects a snapshot pairing the old alt with the new image', async () => {
    const served = await serveFakeDrupal((base) => new FakeDrupal({ base, languages: [{ langcode: 'en', prefix: 'en' }] }));
    servers.push(served);
    const drupal = served.drupal;
    const a = makePng(8, 8, () => [10, 20, 30], 0);
    const b = makePng(8, 8, () => [220, 20, 30], 0);
    const file = drupal.addFile({ filename: 'p.png', mime: 'image/png', bytes: a });
    const media = drupal.addMedia({ en: { file, alt: 'Old alt' } });
    drupal.addArticle({ media, translations: { en: { title: 'T', alias: '/articles/t', body: '<p>x</p>' } } });
    const dir = await tempDir('sync-p1');
    dirs.push(dir);
    const sourceSite = makeSite({ dir, registry, sources: [{ id: 'articles', plugin: 'drupal', owns: ['/articles'], settings: { baseUrl: served.base, languages: [{ langcode: 'en' }], list: false }, operator: { allowPrivateHosts: ['127.0.0.1'] } }] });
    const sync = () => syncSource(sourceSite, 'articles', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: new HostLedger({ dir: null }) });
    const first = await sync();
    assert.equal(first.status, 'selected', `${first.code}: ${first.message}`);
    const selected = await readSelection(sourceSite, 'articles');
    let fired = false;
    drupal.fault = (url) => {
      if (!fired && url.pathname === drupal.files.get(file).url) {
        fired = true;
        drupal.editFile(file, { bytes: b }); // an entity save: same length, new bytes
        drupal.editMedia(media, 'en', { alt: 'New alt' });
      }
      return null;
    };
    const during = await sync();
    assert.equal(fired, true);
    assert.equal(during.accepted, false, `must not select: ${during.status} ${during.message}`);
    assert.equal(during.code, 'SOURCE_CHANGED');
    const d = during.diagnostics.find((x) => x.code === 'SOURCE_CHANGED');
    assert.equal(d.operation, 'readMedia');
    assert.equal(d.retryable, true);
    assert.match(d.message, /during the download/);
    assert.deepEqual(await readSelection(sourceSite, 'articles'), selected, 'the previous snapshot stays selected');
    drupal.fault = null;
    const retried = await sync();
    assert.equal(retried.status, 'selected', 'the next sync reads the new alt with the new image');
  });

  test('an unsupported element rejects the new snapshot with the element named; the previous selection stays', async () => {
    const { drupal, second, sync, sourceSite } = await setup();
    const first = await sync();
    assert.equal(first.status, 'selected');
    const selected = await readSelection(sourceSite, 'articles');
    drupal.editArticle(second, 'en', { body: '<p>Now with a table:</p><table><tr><td>1</td></tr></table>' });
    const rejected = await sync();
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.code, 'DRUPAL_HTML_UNSUPPORTED');
    const d = rejected.diagnostics.find((x) => x.code === 'DRUPAL_HTML_UNSUPPORTED');
    assert.equal(d.nativeId, `${second}:en`);
    assert.match(d.message, /<table> is not supported/);
    assert.equal(d.origin.field, 'field_body');
    assert.deepEqual(await readSelection(sourceSite, 'articles'), selected, 'live/preview untouched, the previous snapshot stays selected');
  });

  test('without the operator allowlist the private Drupal host is refused with the fix', async () => {
    const { sync } = await setup({ allow: false });
    const result = await sync();
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'SOURCE_UNAVAILABLE');
    assert.match(result.message, /non-public address/);
  });

  test('throttling: a 429 with Retry-After blocks the host in the shared ledger; the next sync waits without asking Drupal', async () => {
    const { drupal, sync } = await setup();
    // 48 hours: the server's wait is reported exactly, never capped.
    drupal.fault = () => new Response('{}', { status: 429, headers: { 'content-type': 'application/vnd.api+json', 'retry-after': '172800' } });
    const throttled = await sync();
    assert.equal(throttled.accepted, false);
    assert.equal(throttled.code, 'SOURCE_RATE_LIMITED', throttled.message);
    assert.equal(throttled.retryAfterMs, 172_800_000);
    const reportedAt = Date.now();
    const seen = drupal.requests.length;
    assert.equal(seen, 1, 'a server wait above 2 s is not retried inside the job');
    drupal.fault = null;
    const again = await sync();
    assert.equal(again.code, 'SOURCE_RATE_LIMITED');
    assert.equal(drupal.requests.length, seen, 'the ledger block is in force: no request reached Drupal');
    // The wait the first sync reported agrees with the ledger's refusal (minus the time that passed).
    const elapsed = Date.now() - reportedAt;
    assert.ok(Math.abs(again.retryAfterMs - (throttled.retryAfterMs - elapsed)) <= 2000, `reported ${throttled.retryAfterMs} ms, ledger refuses with ${again.retryAfterMs} ms after ${elapsed} ms`);
  });

  test('connection check through the engine: ok, binding reported, nothing synced', async () => {
    const { dir, sourceSite, drupal } = await setup();
    await mkdir(path.join(dir, 'checks'));
    const result = await checkSourceConnection(sourceSite, 'articles', { registry, scratchDir: path.join(dir, 'checks'), hostLedger: new HostLedger({ dir: null }), minFreeBytes: 0 });
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    assert.equal(result.binding, `${drupal.base}#node--article`);
    assert.equal(await readSelection(sourceSite, 'articles'), null);
  });
});
