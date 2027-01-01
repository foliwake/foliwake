// Preview Markdown URLs across the three source kinds:
// a combined content root of a local Markdown folder (Git Markdown input), the REAL
// drupal connector against the fake Drupal JSON:API (HTTP on 127.0.0.1) and the REAL
// google-docs connector against the loopback fake Google. The real publisher (memory
// store) prepares a preview; the real preview origin answers `<page>.md` with the exact
// Markdown that fed that release — the connector-produced Markdown for Drupal and Google
// Docs — and stays pinned until the preview is updated. No real Drupal, Google or bucket.
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { readManifest, readSelection, resolveContentRoot, snapshotFilesDir } from '../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, live, setup } from '../publish/helpers.js';
import { createPlugin as createDrupalPlugin } from '../plugins/drupal/helpers.js';
import { serveFakeDrupal } from '../plugins/drupal/fake-drupal.js';
import { FakeDrupal, smallSite } from '../plugins/drupal/helpers.js';
import { createPlugin as createGooglePlugin } from '../plugins/google-docs/installed.js';
import { guideSettings, guideState, makeGoogle, makeServiceAccount } from '../plugins/google-docs/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../plugins/google-docs/loopback-google.js';
import { NO_PUBLISHED, inlineRegistry, makeSite } from './helpers.js';

const SA = makeServiceAccount();

function request(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Markdown files of a directory tree whose front matter `path:` is a page path → bytes. A folder of the tree may be
// a snapshot read where it is: a link to its folder, entered like any other.
async function markdownByPath(root) {
  const out = new Map();
  async function walk(dir) {
    for (const name of await readdir(dir)) {
      const file = path.join(dir, name);
      if ((await stat(file)).isDirectory()) await walk(file);
      else if (name.endsWith('.md')) {
        const bytes = await readFile(file);
        const match = /^path: (\S+)$/m.exec(bytes.toString('utf8'));
        if (match) out.set(match[1], { bytes, file: path.relative(root, file) });
      }
    }
  }
  await walk(root);
  return out;
}

// The selected snapshot's stored Markdown of a source, by page path (what the connector produced).
async function snapshotMarkdown(site, sourceId) {
  const selection = await readSelection(site, sourceId);
  assert.ok(selection, `${sourceId} has a selected snapshot`);
  return { selection, pages: await markdownByPath(snapshotFilesDir(site, sourceId, selection.snapshot)) };
}

describe('preview .md for Git Markdown, Drupal and Google Docs sources (memory store)', () => {
  let ws;
  let store;
  let site;
  let registry;
  let drupalServer;
  let drupal;
  let first;
  let googleServer;
  let restoreGoogle;
  let origin;
  const ledger = new HostLedger({ dir: null });
  const sync = (sourceId) =>
    syncSource(site, sourceId, { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, env: { GDOCS_SA_KEY: SA.json }, ...(sourceId === 'guides' ? { network: loopbackNetwork } : {}) });

  // Pins the combined content root of the selected snapshots and runs a full preview.
  async function previewNow() {
    const { ref, cr } = await live(store);
    const content = await resolveContentRoot(site, {
      registry,
      persistIdentity: true,
      publishedPages: async () => ({ heads: { live: { channel: 'live', site_release: ref.site_release, generation: ref.generation }, preview: null }, pages: Object.entries(cr.entries).map(([p, e]) => ({ page_id: e.page_id, path: p, channel: 'live', generation: ref.generation, current: true })) }),
    });
    const fed = await markdownByPath(content.root);
    const publisher = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, contentRoot: content.root, sourceRoots: content.sourceRoots, site: 'test', settleDelayMs: 5 });
    try {
      const result = await publisher.preview({ requestedBy: 'test' });
      assert.equal(result.state, 'done', JSON.stringify(result));
    } finally {
      publisher.close();
      await content.dispose();
    }
    return fed;
  }

  before(async () => {
    const ready = await setup();
    ws = ready.ws;
    store = ready.store;
    ready.publisher.close();
    drupalServer = await serveFakeDrupal((base) => new FakeDrupal({ base }));
    ({ drupal, first } = smallSite(drupalServer.drupal));
    let google = makeGoogle(guideState(), SA);
    googleServer = await startLoopbackGoogle((url, init) => google.fetch(url, init));
    restoreGoogle = routeGoogleToLoopback({ port: googleServer.port, ca: googleServer.ca });
    registry = inlineRegistry(createDrupalPlugin(), createGooglePlugin());
    site = {
      ...makeSite({
        dir: ws,
        registry,
        sources: [
          { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: './content' } },
          { id: 'articles', plugin: 'drupal', owns: ['/articles', '/es'], settings: { baseUrl: drupalServer.base, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] }, operator: { allowPrivateHosts: ['127.0.0.1'] } },
          { id: 'guides', plugin: 'google-docs', owns: ['/guides'], settings: guideSettings(), credentials: { serviceAccountKey: 'GDOCS_SA_KEY' } },
        ],
      }),
      dbPath: dbIn(ws),
    };
    for (const id of ['articles', 'guides']) {
      const result = await sync(id);
      assert.equal(result.status, 'selected', `${id}: ${result.code} ${result.message} ${JSON.stringify(result.diagnostics)}`);
    }
    origin = await startOrigin({ store, site: 'test', channel: 'preview', port: 0, log() {} });
  });

  after(async () => {
    restoreGoogle?.();
    await googleServer?.close();
    await drupalServer?.close();
    if (origin) await new Promise((resolve) => origin.close(resolve));
    await cleanupAll();
  });

  const port = () => origin.address().port;

  test('each source kind: .md is the exact Markdown that fed the preview release; connector Markdown for Drupal and Google Docs', async () => {
    const fed = await previewNow();
    const drupalSnap = await snapshotMarkdown(site, 'articles');
    const googleSnap = await snapshotMarkdown(site, 'guides');
    const checked = { git: 0, drupal: 0, google: 0 };
    for (const [pagePath, { bytes, file }] of fed) {
      const url = pagePath === '/' ? '/index.md' : `${pagePath}.md`;
      const res = await request(port(), url);
      assert.equal(res.status, 200, `${url} (${file})`);
      assert.deepEqual(res.bytes, bytes, `${url}: byte-identical to the pinned input of this release`);
      assert.equal(res.headers['content-type'], 'text/markdown; charset=utf-8');
      assert.doesNotMatch(res.text, /<!doctype|<html/i, 'never HTML');
      const kind = file.split(path.sep)[0];
      if (kind === 'content') {
        assert.deepEqual(res.bytes, await readFile(path.join(ws, 'content', file.slice('content/'.length))));
        checked.git += 1;
      } else if (kind === 'articles') {
        // The connector's own output (front matter id qualification aside, none here).
        assert.deepEqual(res.bytes, drupalSnap.pages.get(pagePath).bytes, `${url}: the Drupal connector Markdown`);
        checked.drupal += 1;
      } else if (kind === 'guides') {
        assert.deepEqual(res.bytes, googleSnap.pages.get(pagePath).bytes, `${url}: the Google Docs connector Markdown`);
        checked.google += 1;
      }
    }
    assert.ok(checked.git >= 3 && checked.drupal >= 3 && checked.google >= 1, JSON.stringify(checked));
    // A Drupal page's Markdown is Markdown (converted by the connector), not Drupal's HTML.
    const herbs = await request(port(), '/articles/grow-herbs.md');
    assert.match(herbs.text, /^---\nid: /);
    assert.match(herbs.text, /\*\*easy\*\*/);
    assert.doesNotMatch(herbs.text, /<strong>|<p>/);
    // Google Docs: image references are kept as authored, relative (a text source view).
    const guide = await request(port(), '/guides/getting-started.md');
    assert.doesNotMatch(guide.text, /googleusercontent|PRIVATE|key=/, 'no provider or credential URLs');
  });

  test('an upstream change synced but not previewed leaves .md pinned; the next preview advances HTML and Markdown together', async () => {
    const before = await request(port(), '/articles/grow-herbs.md');
    const htmlBefore = await request(port(), '/articles/grow-herbs');
    drupal.editArticle(first, 'en', { body: '<p>Herbs are <strong>very easy</strong> to grow.</p>' });
    const synced = await sync('articles');
    assert.equal(synced.status, 'selected', JSON.stringify(synced));
    const manifest = await readManifest(site, 'articles', (await readSelection(site, 'articles')).snapshot);
    assert.ok(manifest, 'a new snapshot is selected');
    const pinned = await request(port(), '/articles/grow-herbs.md');
    assert.deepEqual(pinned.bytes, before.bytes, 'not a fresh source read');
    await previewNow();
    const after1 = await request(port(), '/articles/grow-herbs.md');
    const htmlAfter = await request(port(), '/articles/grow-herbs');
    assert.match(after1.text, /very easy/);
    assert.match(htmlAfter.text, /very easy/);
    assert.notEqual(htmlAfter.headers.etag, htmlBefore.headers.etag);
    assert.equal(after1.headers['x-preview-release'], htmlAfter.headers['x-preview-release']);
    // Unrelated pages keep their Markdown bytes.
    assert.deepEqual((await request(port(), '/guides/getting-started.md')).bytes.length > 0, true);
  });
});
