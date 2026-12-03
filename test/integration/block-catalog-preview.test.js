// The author catalog on preview (packages/origin/src/block-catalog.ts): a site
// made with the engine's starter, its code released with the real publisher,
// served by the origin. Preview only, behind the preview credentials; the
// release's page shell (its CSS and loader) and code-file image URLs.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { png, starterSite } from '../blocks/helpers.js';

const TOKEN = 'block-catalog-preview-token-0123456789abcdef';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe('author catalog on preview', () => {
  let site;
  let store;
  let preview;
  let live;
  let open;
  let cd;

  before(async () => {
    site = await starterSite();
    await site.write('components/note/box.png', await png());
    await site.write('components/note/note.example.md', '# Note\n\n<!-- example: Picture {#picture} -->\n\n:::note\n\n### A box\n\nSee it below.\n\n:::\n\n![A blue box](box.png)\n');
    const git = (...args) => execFileSync('git', args, { cwd: site.cwd, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Foliwake Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    await site.write('.git/info/exclude', 'foliwake.config.json\n.foliwake/\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'Site');
    store = createMemoryStore();
    const publisher = await createPublisher({ store, dbPath: path.join(site.cwd, '.foliwake', 'publisher.sqlite'), cwd: site.cwd, site: 'test', settleDelayMs: 5 });
    for (const result of [await publisher.init({ requestedBy: 'test' }), await publisher.publish({ pages: ['home', 'blocks'], requestedBy: 'test' })]) {
      assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    }
    assert.equal((await publisher.preview({ pages: ['home'], requestedBy: 'test' })).state, 'done');
    const ref = JSON.parse((await store.get('refs/live.json')).body.toString('utf8'));
    cd = JSON.parse((await store.get(`site-releases/${ref.site_release}.json`)).body.toString('utf8')).code_release;
    preview = await listen(store, { channel: 'preview', authToken: TOKEN });
    open = await listen(store, { channel: 'preview' });
    live = await listen(store, { channel: 'live' });
  });
  after(async () => {
    await preview?.close();
    await open?.close();
    await live?.close();
    await site?.remove();
  });

  test('needs the preview credentials', async () => {
    const response = await fetch(`${preview.origin}/_foliwake/blocks`);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /^Basic realm="Foliwake preview"/);
  });

  test('the navigator lists the release blocks and their examples, and mounts none of them', async () => {
    const response = await fetch(`${preview.origin}/_foliwake/blocks`, { headers: AUTH });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /^no-store/);
    assert.equal(response.headers.get('x-code-release'), cd);
    const html = await response.text();
    assert.match(html, /<title>Blocks<\/title>/);
    assert.deepEqual([...html.matchAll(/<li data-block="([a-z-]+)"/g)].map((m) => m[1]), ['note', 'quiz', 'steps']);
    assert.match(html, /<a href="#block-note\/picture"><span class="fwn-name">Picture<\/span>/);
    assert.match(html, /data-frame-base="\/_foliwake\/blocks\/"/);
    assert.doesNotMatch(html, /scripts\/components\.js|data-component-css|<iframe/);
  });

  test('serves one block of the release catalog in the release page shell: its stylesheets, loader, code-file images', async () => {
    const response = await fetch(`${preview.origin}/_foliwake/blocks/note`, { headers: AUTH });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /^no-store/);
    assert.equal(response.headers.get('x-code-release'), cd);
    const html = await response.text();
    assert.match(html, /<html lang="en" data-env="preview" data-html-contract="2">/);
    assert.ok(html.includes(`<link rel="stylesheet" href="/code/${cd}/components/note/note.css" data-component-css="note">`));
    assert.doesNotMatch(html, /data-component-css="(quiz|steps)"/, 'only the stylesheets of this block');
    assert.ok(html.includes(`<script type="module" src="/code/${cd}/scripts/components.js"></script>`));
    assert.match(html, /<h2 class="fw-catalog-chrome">Note <code>:::note<\/code><\/h2>/);
    assert.match(html, /<pre><code>:::note\n\n### A box/);
    assert.ok(html.includes(`src="/code/${cd}/components/note/box.png"`), 'image URL rebased to the release');
    assert.doesNotMatch(html, /\/_foliwake\/blocks\/code\//);
    const image = await fetch(`${preview.origin}/code/${cd}/components/note/box.png`, { headers: AUTH });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal((await fetch(`${preview.origin}/code/${cd}/components/note/note.example.md`, { headers: AUTH })).status, 404, 'example files are not release files');
    for (const missing of ['nope', 'Note', 'note/more']) assert.equal((await fetch(`${preview.origin}/_foliwake/blocks/${missing}`, { headers: AUTH })).status, 404, missing);
    assert.equal((await fetch(`${preview.origin}/_foliwake/blocks/note`)).status, 401, 'one-block pages need the credentials too');
  });

  test('an open preview serves it too; live never does', async () => {
    assert.equal((await fetch(`${open.origin}/_foliwake/blocks`)).status, 200);
    assert.equal((await fetch(`${open.origin}/_foliwake/blocks/quiz`)).status, 200);
    assert.equal((await fetch(`${live.origin}/_foliwake/blocks`)).status, 404);
    assert.equal((await fetch(`${live.origin}/_foliwake/blocks/quiz`)).status, 404);
  });
});
