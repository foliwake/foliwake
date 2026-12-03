// Site setting media.resize: the default (engine) publishes exactly what
// origin/main 77c180e published: the same stored bodies, entry digests,
// metadata, media keys and variant cache keys (test/fixtures/media/engine-pages.json,
// recorded with record-engine-pages.mjs). Its preview serves the stored body
// unchanged, CDN-looking text and links included.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { startOrigin } from '@foliwake/origin/server';
import { engineScenario } from '../fixtures/media/engine-pages-scenario.js';
import { cleanupAll } from './helpers.js';

after(cleanupAll);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RECORDED = JSON.parse(await readFile(path.join(ROOT, 'test/fixtures/media/engine-pages.json'), 'utf8'));

test('engine mode: bodies, entry digests, metadata, media keys and cache keys as on origin/main', async (t) => {
  const now = await engineScenario(ROOT);
  if (RECORDED.platform !== now.platform || RECORDED.versions !== now.versions) {
    t.skip(`recorded on ${RECORDED.platform} with other library versions; re-record with test/fixtures/media/record-engine-pages.mjs`);
    return;
  }
  assert.deepEqual(now.keys, RECORDED.keys);
  assert.deepEqual(now.entries, RECORDED.entries);
});

test('engine mode: the preview listener serves the stored body byte for byte (no image rewrite)', async () => {
  const helpers = await import('./helpers.js');
  const { ws, store, publisher } = await helpers.setup();
  const url = `https://media.example.net/cdn-cgi/image/width=480,format=auto,quality=80,metadata=none/media/${'a'.repeat(64)}.png`;
  await helpers.writeContent(ws, 'gallery.md', `---\nid: gallery\npath: /gallery\ntitle: Gallery\n---\n\n# Gallery\n\nText: ${url} 480w. A [link](${url}).\n`);
  const previewed = await publisher.preview({ pages: ['gallery'], requestedBy: 'owner' });
  assert.equal(previewed.state, 'done', JSON.stringify(previewed));
  const ref = await helpers.readJson(store, 'refs/preview.json');
  const sr = await helpers.readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const cr = await helpers.readJson(store, `preview/content-releases/${sr.content_release}.json`);
  const stored = (await store.get(`preview/blobs/sha256/${cr.entries['/gallery'].body.slice(7)}`)).body;
  assert.match(stored.toString('utf8'), /cdn-cgi\/image/);
  const server = await startOrigin({ store, site: 'test', channel: 'preview', port: 0, defaultBranch: 'main', log() {} });
  try {
    const response = await fetch(`http://localhost:${server.address().port}/gallery.plain.html`);
    assert.equal(response.status, 200);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(stored));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    publisher.close();
  }
});
