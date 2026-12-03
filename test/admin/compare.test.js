// Stored live/preview comparison of one page (admin redesign C1): plain text
// extracted on the server (never HTML), the size cap, and a REAL admin on a
// fresh SeaweedFS bucket — a changed page, a page identical to live, a new
// page (live null), a live-only page (preview null), the reviewed preview
// pinned with `?preview=` (409 PREVIEW_CHANGED), unknown pages, the session
// requirement and a body that fails its digest check (500 INTEGRITY). The
// original-source link of a local-folder page is reported as unsupported,
// without a filesystem path.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { COMPARE_TEXT_MAX_BYTES, capText, htmlToText } from '../../dist/admin/compare.js';
import { runCommand } from '../../dist/cli/commands.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { createS3Store } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { request, signIn, startAdmin } from './helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;

describe('text extraction', () => {
  test('tags, scripts, styles, comments and templates removed; entities decoded; paragraphs kept', () => {
    const html = '<h1 class="t">Title &amp; more</h1>\n<p>One   <em>two</em>\n three&nbsp;four</p><script>alert("x")</script><style>p{color:red}</style><!-- note --><ul><li>A</li><li>B<br>C</li></ul><template><p>hidden</p></template><p>&lt;b&gt; &#169; &#x1F600; &#0; &bogus;</p>';
    assert.equal(htmlToText(html), 'Title & more\n\nOne two three four\n\nA\n\nB\nC\n\n<b> © 😀 � &bogus;');
    assert.equal(htmlToText('<p>unclosed <script>steal()'), 'unclosed');
    assert.equal(htmlToText('plain   text'), 'plain text', 'input line separators are spaces');
    assert.equal(htmlToText(''), '');
  });

  test('the cap is in UTF-8 bytes and never cuts a character', () => {
    const long = 'é'.repeat(COMPARE_TEXT_MAX_BYTES); // 2 bytes each
    const cut = capText(long);
    assert.equal(cut.truncated, true);
    assert.equal(Buffer.byteLength(cut.text), COMPARE_TEXT_MAX_BYTES);
    assert.ok(!cut.text.includes('�'));
    assert.deepEqual(capText('short'), { text: 'short', truncated: false });
    const odd = capText('aé', 2);
    assert.deepEqual(odd, { text: 'a', truncated: true });
  });
});

describe('GET /api/sites/:id/pages/:pageId/compare and …/source-link on a real admin (SeaweedFS)', { skip }, () => {
  let p;
  let admin;
  let client;
  let content;
  let store;

  const write = (name, id, pagePath, title, body) => writeFile(path.join(content, name), `---\nid: ${id}\npath: ${pagePath}\ntitle: ${title}\ndescription: About ${title}\n---\n\n# ${title}\n\n${body}\n`);
  async function run(route, body) {
    const started = await client.post(`/api/sites/a${route}`, body);
    assert.equal(started.status, 202, started.text);
    for (const deadline = Date.now() + 60_000; ; ) {
      const got = await client.get(`/api/sites/a/operations/${started.json.job.id}`);
      if (got.json.state !== 'running') return got.json;
      if (Date.now() > deadline) throw new Error('job still running');
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  async function cli(name, args, extra = {}) {
    const { log, error } = console;
    console.log = () => {};
    console.error = () => {};
    try {
      return await runCommand({ name, args, options: { config: p.file, site: 'a', ...extra } });
    } finally {
      console.log = log;
      console.error = error;
    }
  }
  const compare = (pageId, query = '') => client.get(`/api/sites/a/pages/${encodeURIComponent(pageId)}/compare${query}`);
  const json = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));

  before(async () => {
    p = await makeProject({ ids: ['a'] });
    assert.match(p.site('a').store.bucket, /^foliwake-test-a-/);
    store = createS3Store(p.site('a').store);
    const config = JSON.parse(await readFile(p.file, 'utf8'));
    const [site] = config.sites;
    content = path.join(p.root, site.sources[0].settings.root);
    config.listeners = { livePort: 28390, previewPort: 28391 };
    config.sites = [{ ...site, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: site.sources[0].settings.root } }] }];
    await writeFile(p.file, `${JSON.stringify(config, null, 2)}\n`);
    await write('about.md', 'about', '/about', 'About us', 'We started in 2020.');
    process.env.FOLIWAKE_SETTLE_DELAY_MS = '20';
    assert.equal((await codePrepareThroughCore({ configFile: p.file, site: 'a' })).code, 0);
    admin = await startAdmin(p.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    client = await signIn(admin);

    const first = await run('/preview', { pages: null });
    assert.equal(first.state, 'succeeded', first.message);
    const view = (await client.get('/api/sites/a/release')).json;
    const published = await run('/publish', { pages: view.pages.map((page) => page.pageId), expect: view.expect });
    assert.equal(published.state, 'succeeded', published.message);
    // about changes, fresh is new; then extra is published by the CLI after the preview (live only).
    await write('about.md', 'about', '/about', 'About us', 'We started in 2020 and moved in 2024.');
    await write('fresh.md', 'fresh', '/fresh', 'Fresh page', 'Brand new.');
    const second = await run('/preview', { pages: null });
    assert.equal(second.state, 'succeeded', second.message);
    await write('extra.md', 'extra', '/extra', 'Extra', 'Published directly.');
    assert.equal(await cli('publish', ['extra'], { json: true, wait: true }), 0);
  });

  after(async () => {
    await admin?.stop();
    if (p) {
      await deleteTestBucket(p.site('a').store).catch(() => {});
      await p.cleanup();
    }
  });

  test('the session is required (401 without it)', async () => {
    const got = await request(admin, { path: '/api/sites/a/pages/about/compare' });
    assert.equal(got.status, 401);
    assert.equal(got.json.error.code, 'UNAUTHENTICATED');
    assert.equal((await request(admin, { path: '/api/sites/a/pages/about/source-link' })).status, 401);
  });

  test('a changed page: both stored versions as text, never HTML', async () => {
    const view = (await client.get('/api/sites/a/release')).json;
    const got = await compare('about', `?preview=${view.preview.release}`);
    assert.equal(got.status, 200, got.text);
    const { preview, live, same, pageId } = got.json;
    assert.equal(pageId, 'about');
    assert.equal(same, false);
    assert.equal(preview.release, view.preview.release);
    assert.equal(live.release, view.live.release);
    assert.deepEqual([preview.path, live.path, preview.title, preview.description], ['/about', '/about', 'About us', 'About About us']);
    assert.match(preview.text, /moved in 2024/);
    assert.doesNotMatch(live.text, /moved in 2024/);
    assert.match(live.text, /We started in 2020\./);
    for (const s of [preview, live]) {
      assert.doesNotMatch(s.text, /<[a-z/!]/i, 'no markup');
      assert.equal(s.truncated, false);
      assert.ok(s.bytes > s.text.length / 2, 'bytes: the stored body size');
    }
    assert.doesNotMatch(got.text, /<h1|<p>/, 'no HTML anywhere in the response');
  });

  test('an unchanged page is same; a new page has no live side; a live-only page has no preview side', async () => {
    const help = await compare('help');
    assert.equal(help.status, 200, help.text);
    assert.equal(help.json.same, true);
    assert.equal(help.json.preview.text, help.json.live.text);
    const fresh = await compare('fresh');
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal(fresh.json.live, null);
    assert.match(fresh.json.preview.text, /Brand new\./);
    assert.equal(fresh.json.same, false);
    const extra = await compare('extra');
    assert.equal(extra.status, 200, extra.text);
    assert.equal(extra.json.preview, null);
    assert.match(extra.json.live.text, /Published directly\./);
  });

  test('the reviewed preview is pinned: another release is 409 PREVIEW_CHANGED with the current one; malformed is 400', async () => {
    const current = (await client.get('/api/sites/a/release')).json.preview.release;
    const stale = await compare('about', `?preview=sr_${'0'.repeat(32)}`);
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, 'PREVIEW_CHANGED');
    assert.equal(stale.json.error.currentRelease, current);
    assert.equal((await compare('about', '?preview=latest')).status, 400);
  });

  test('unknown pages are 404 PAGE_UNKNOWN; unknown sites 404', async () => {
    const got = await compare('no-such-page');
    assert.equal(got.status, 404);
    assert.equal(got.json.error.code, 'PAGE_UNKNOWN');
    assert.equal((await client.get('/api/sites/zzz/pages/about/compare')).status, 404);
  });

  test('source link of a local-folder page: none, and no filesystem path in the answer', async () => {
    const got = await client.get('/api/sites/a/pages/about/source-link');
    assert.equal(got.status, 200, got.text);
    assert.deepEqual(got.json, { pageId: 'about', url: null, provider: 'local-markdown', reason: 'unsupported-provider' });
    assert.ok(!got.text.includes(p.root), 'no local path');
  });

  test('a stored body that fails its digest check is 500 INTEGRITY (nothing else is shown in its place)', async () => {
    const ref = await json('refs/preview.json');
    const sr = await json(`preview/site-releases/${ref.site_release}.json`);
    const cr = await json(`preview/content-releases/${sr.content_release}.json`);
    const key = `preview/blobs/sha256/${cr.entries['/fresh'].body.slice('sha256:'.length)}`;
    const original = await store.get(key);
    assert.equal(original.status, 'ok');
    const replaced = await store.putIfMatch(key, Buffer.from('<p>tampered</p>'), original.token, 'text/html; charset=utf-8');
    assert.equal(replaced.status, 'ok');
    const got = await compare('fresh');
    assert.equal(got.status, 500);
    assert.equal(got.json.error.code, 'INTEGRITY');
    assert.doesNotMatch(got.text, /tampered/);
  });
});
