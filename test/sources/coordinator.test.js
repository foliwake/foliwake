// Sync coordinator: two Markdown folders in one
// site, a deterministic failing plugin, credentials redaction and the
// approved HTTP access.
import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createApprovedFetch, syncSource, syncSources } from '../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../dist/sources/identity.js';
import { readLatestAttempts } from '../../dist/sources/attempts.js';
import { frontMatterId } from '../../dist/sources/plugin-helpers.js';
import { readManifest, readSelection, snapshotFilesDir } from '../../dist/sources/snapshots.js';
import { installPlugins, makeFolder, makeSite, pageText, registryOf, removeDir, tempDir, writeFixturePages , NO_PUBLISHED, pagesReader, markPublisherHistory } from './helpers.js';

const NO_PAGES = NO_PUBLISHED;
let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('coordinator-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));
async function siteDir() {
  const dir = await tempDir('coordinator');
  dirs.push(dir);
  return dir;
}

describe('two local Markdown sources in one site', () => {
  test('same native id and same image name stay distinct; restart and rename keep page ids', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [
      { file: 'index.md', id: 'home', pagePath: '/', title: 'Home' },
      { file: 'help/intro.md', id: 'intro', pagePath: '/help/intro', title: 'Help intro', image: '../images/road.jpg' },
    ]);
    await makeFolder(path.join(dir, 'guides'), [{ file: 'intro.md', id: 'intro', pagePath: '/guides/intro', title: 'Guide intro', image: './images/road.jpg' }]);
    // Same file name, different bytes in the second folder.
    const guideImage = path.join(dir, 'guides', 'images', 'road.jpg');
    await writeFile(guideImage, await (await import('sharp')).default({ create: { width: 40, height: 20, channels: 3, background: '#c33' } }).jpeg().toBuffer());
    const sources = [
      { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help'], settings: { root: './content' } },
      { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './guides' } },
    ];
    const site = makeSite({ dir, sources, registry });
    const results = await syncSources(site, null, { registry, publishedPages: NO_PAGES });
    assert.deepEqual(results.map((r) => r.status), ['selected', 'selected'], JSON.stringify(results.map((r) => r.diagnostics)));
    const [content, guides] = results;
    assert.deepEqual(content.items.map((i) => [i.native_id, i.page_id, i.path]), [['home', 'home', '/'], ['intro', 'intro', '/help/intro']]);
    const guidesId = guides.items[0].page_id;
    assert.match(guidesId, /^intro-[0-9a-f]{12}$/, 'a namespaced id always carries the hash of [source, native]');
    assert.deepEqual(guides.items.map((i) => [i.native_id, i.path]), [['intro', '/guides/intro']]);
    // The guides snapshot carries the substituted id; the folder is untouched.
    const guidesFiles = snapshotFilesDir(site, 'guides', guides.snapshot);
    assert.equal(frontMatterId(await readFile(path.join(guidesFiles, 'intro.md'))), guidesId);
    assert.equal(frontMatterId(await readFile(path.join(dir, 'guides', 'intro.md'))), 'intro');
    // Equal image names, different bytes, each in its own source snapshot.
    const contentFiles = snapshotFilesDir(site, 'content', content.snapshot);
    assert.notDeepEqual(await readFile(path.join(contentFiles, 'images/road.jpg')), await readFile(path.join(guidesFiles, 'images/road.jpg')));
    // The content source's snapshot is byte-identical to the folder (no substitution needed).
    assert.deepEqual(await readFile(path.join(contentFiles, 'help/intro.md')), await readFile(path.join(dir, 'content', 'help/intro.md')));

    // Restart: a new run over the same state reuses every id; nothing changed → unchanged.
    const again = await syncSources(makeSite({ dir, sources, registry }), null, { registry, publishedPages: NO_PAGES });
    assert.deepEqual(again.map((r) => r.status), ['unchanged', 'unchanged']);
    // Rename: the file moves, its identity (front-matter id) does not.
    await rename(path.join(dir, 'guides', 'intro.md'), path.join(dir, 'guides', 'start.md'));
    const renamed = await syncSource(site, 'guides', { registry, publishedPages: NO_PAGES });
    assert.equal(renamed.status, 'selected');
    assert.deepEqual(renamed.items.map((i) => [i.native_id, i.page_id, i.document]), [['intro', guidesId, 'start.md']]);
    const rows = (await readIdentityFile(site.dbPath, site.id)).bindings;
    assert.deepEqual(rows.map((r) => [r.source, r.native_id, r.page_id, r.basis]), [['content', 'home', 'home', 'primary'], ['content', 'intro', 'intro', 'primary'], ['guides', 'intro', guidesId, 'qualified']]);
  });

  test('a path outside the source ownership and a path claimed by another source never select', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }, { file: 'x.md', id: 'x', pagePath: '/guides/x', title: 'X' }]);
    await makeFolder(path.join(dir, 'guides'), [{ file: 'x.md', id: 'gx', pagePath: '/guides/x', title: 'X' }]);
    // First the content folder owns everything and selects /guides/x …
    const wide = makeSite({ dir, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], registry });
    assert.equal((await syncSource(wide, 'content', { registry, publishedPages: NO_PAGES })).status, 'selected');
    // … then ownership is narrowed: content's /guides/x is not owned any more, and guides' /guides/x conflicts with content's selection.
    const narrow = makeSite({ dir, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } }, { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './guides' } }], registry });
    const before = await readSelection(narrow, 'content');
    const notOwned = await syncSource(narrow, 'content', { registry, publishedPages: NO_PAGES });
    assert.equal(notOwned.status, 'rejected');
    assert.equal(notOwned.code, 'SOURCE_PATH_NOT_OWNED');
    assert.deepEqual(await readSelection(narrow, 'content'), before);
    const conflict = await syncSource(narrow, 'guides', { registry, publishedPages: NO_PAGES });
    assert.equal(conflict.status, 'rejected');
    assert.equal(conflict.code, 'SOURCE_PATH_CONFLICT');
    assert.equal(await readSelection(narrow, 'guides'), null);
  });

  test('a content error rejects the attempt (stored with its diagnostics); the previous selection stays', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
    const site = makeSite({ dir, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], registry });
    const good = await syncSource(site, 'content', { registry, publishedPages: NO_PAGES });
    assert.equal(good.status, 'selected');
    await writeFile(path.join(dir, 'content', 'index.md'), pageText({ id: 'home', pagePath: '/', title: 'Home', image: './missing.jpg' }));
    const missing = await syncSource(site, 'content', { registry, publishedPages: NO_PAGES });
    assert.equal(missing.status, 'rejected');
    assert.equal(missing.accepted, false);
    assert.equal(missing.code, 'CONTENT_IMAGE_NOT_FOUND');
    assert.deepEqual(missing.selected.snapshot, good.snapshot);
    assert.match(missing.message, /new changes were NOT accepted, snapshot ss_[0-9a-f]{32} from .* stays selected/);
    assert.ok(missing.diagnostics.some((d) => d.code === 'CONTENT_IMAGE_NOT_FOUND' && d.origin?.kind === 'file' && d.origin.file === 'missing.jpg'));
    await writeFile(path.join(dir, 'content', 'index.md'), pageText({ id: 'home', pagePath: '/', title: 'Home', body: '<b>raw</b>' }));
    const content = await syncSource(site, 'content', { registry, publishedPages: NO_PAGES });
    assert.equal(content.status, 'rejected');
    assert.equal(content.code, 'CONTENT_RAW_HTML');
    const d = content.diagnostics.find((x) => x.code === 'CONTENT_RAW_HTML');
    assert.deepEqual(d.origin, { kind: 'file', file: 'index.md', line: 9, column: 1 }, 'identity location map: the file position');
    await writeFile(path.join(dir, 'content', 'broken.md'), '# no front matter\n');
    const broken = await syncSource(site, 'content', { registry, publishedPages: NO_PAGES });
    assert.equal(broken.status, 'rejected');
    assert.ok(broken.diagnostics.some((x) => x.code === 'CONTENT_ID_INVALID'));
    assert.equal((await readSelection(site, 'content')).snapshot, good.snapshot);
    const attempts = await readLatestAttempts(site.dbPath, site.id);
    const latest = attempts.get('content').latest;
    assert.equal(latest.status, 'rejected');
    assert.equal(latest.sequence, broken.attempt);
    assert.ok(latest.diagnostics.length >= 1);
    assert.ok(latest.failed_items.some((f) => f.native_id.startsWith('file:') || f.native_id === 'home'));
  });

  test('a duplicated front-matter id is listed once and reported as CONTENT_ID_DUPLICATE', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'a.md', id: 'same', pagePath: '/a', title: 'A' }, { file: 'b.md', id: 'same', pagePath: '/b', title: 'B' }]);
    const site = makeSite({ dir, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], registry });
    const result = await syncSource(site, 'content', { registry, publishedPages: NO_PAGES });
    assert.equal(result.status, 'rejected');
    assert.equal(result.code, 'CONTENT_ID_DUPLICATE');
    assert.match(result.diagnostics.find((d) => d.code === 'CONTENT_ID_DUPLICATE').message, /a\.md, b\.md/);
  });
});

describe('deterministic failing plugin: nothing partial or obsolete is ever selected', () => {
  async function run(mode, { options = {}, settings = {} } = {}) {
    const dir = await siteDir();
    const site = makeSite({ dir, sources: [{ id: 'f', plugin: 'fixture-failing', owns: ['/fail'], settings: { mode, ...settings } }], registry });
    const result = await syncSource(site, 'f', { registry, publishedPages: NO_PAGES, ...options });
    return { site, result, selection: await readSelection(site, 'f') };
  }
  const cases = [
    ['throw-scan', 'failed', 'SOURCE_SYNC_FAILED', /the upstream is down/],
    ['duplicate', 'failed', 'SOURCE_INVALID_OUTPUT', /listed item "n1" twice/],
    ['error-page', 'rejected', 'SOURCE_RATE_LIMITED', /item n2: too many requests; the new changes were NOT accepted/],
    ['missing-page', 'rejected', 'SOURCE_ITEM_MISSING', /not accepted/i],
    ['media-error', 'rejected', 'SOURCE_UNAVAILABLE', /not accepted/i],
    ['invalid-output', 'rejected', 'SOURCE_INVALID_OUTPUT', /readPage/],
    ['wrong-id', 'rejected', 'SOURCE_INVALID_OUTPUT', /not accepted/i],
    ['not-owned', 'rejected', 'SOURCE_PATH_NOT_OWNED', /not accepted/i],
    ['escape-media', 'rejected', 'SOURCE_INVALID_OUTPUT', /not accepted/i],
    ['omit-media', 'rejected', 'SOURCE_MEDIA_INCOMPLETE', /not accepted/i],
  ];
  for (const [mode, status, code, message] of cases) {
    test(`${mode} → ${status} ${code}`, async () => {
      const { result, selection } = await run(mode);
      assert.equal(result.status, status, JSON.stringify(result));
      assert.equal(result.code, code);
      assert.equal(result.accepted, false);
      assert.match(result.message, message);
      assert.ok(result.diagnostics.some((d) => d.code === code));
      assert.equal(selection, null);
      assert.equal(result.selected, null);
    });
  }

  test('retry information of an error result is kept; missing is not a deletion', async () => {
    const { result } = await run('error-page');
    const d = result.diagnostics.find((x) => x.code === 'SOURCE_RATE_LIMITED');
    assert.equal(d.retryable, true);
    assert.equal(d.nativeId, 'n2');
    const missing = (await run('missing-page')).result.diagnostics.find((x) => x.code === 'SOURCE_ITEM_MISSING');
    assert.equal(missing.nativeId, 'n2');
  });

  test('budgets: endless pagination is incomplete (requests, items); a slow plugin hits the time limit; cancellation', async () => {
    assert.equal((await run('endless', { options: { limits: { maxRequests: 20 } } })).result.code, 'SOURCE_LIMIT_EXCEEDED');
    const items = await run('endless', { options: { limits: { maxItems: 5 } } });
    assert.equal(items.result.code, 'SOURCE_LIMIT_EXCEEDED');
    assert.match(items.result.message, /more than 5 items: the discovery is incomplete/);
    const started = Date.now();
    const slow = await run('slow', { options: { timeoutMs: 200 } });
    assert.equal(slow.result.code, 'SOURCE_LIMIT_EXCEEDED');
    assert.ok(Date.now() - started < 5000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const cancelled = await run('slow', { options: { signal: controller.signal } });
    assert.equal(cancelled.result.status, 'cancelled');
    assert.equal(cancelled.result.code, 'SOURCE_CANCELLED');
    assert.equal(cancelled.selection, null);
  });

  test('empty discovery is a complete, selectable answer (distinct from unavailable)', async () => {
    const { result, selection } = await run('empty');
    assert.equal(result.status, 'selected');
    assert.deepEqual(result.items, []);
    assert.equal(selection.snapshot, result.snapshot);
  });

  test('a failed sync keeps the previous selection; partial media never replaces it', async () => {
    const dir = await siteDir();
    const ok = makeSite({ dir, sources: [{ id: 'f', plugin: 'fixture-failing', owns: ['/fail'], settings: { mode: 'ok', count: 3 } }], registry });
    const good = await syncSource(ok, 'f', { registry, publishedPages: NO_PAGES });
    assert.equal(good.status, 'selected');
    assert.equal(good.items.length, 3);
    const broken = makeSite({ dir, sources: [{ id: 'f', plugin: 'fixture-failing', owns: ['/fail'], settings: { mode: 'media-error', count: 3 } }], registry });
    const failed = await syncSource(broken, 'f', { registry, publishedPages: NO_PAGES });
    assert.equal(failed.status, 'rejected');
    const selection = await readSelection(broken, 'f');
    assert.equal(selection.snapshot, good.snapshot);
    assert.equal((await readManifest(broken, 'f', selection.snapshot)).items.length, 3);
  });
});

describe('credentials', () => {
  test('values reach only the plugin; results, diagnostics, logs and manifests are redacted', async () => {
    const dir = await siteDir();
    const secret = 'sup3r-secret-token';
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: secret, items: [{ nativeId: 'a', path: '/docs/a', title: 'A', body: 'A.' }, { nativeId: 'b', path: '/docs/b', title: 'B', body: 'B.', fail: true }] });
    const site = makeSite({ dir, sources: [{ id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' } }], registry });
    const logs = [];
    const result = await syncSource(site, 'docs', { registry, publishedPages: NO_PAGES, env: { DOCS_TOKEN: secret }, log: (level, message) => logs.push(message) });
    assert.equal(result.status, 'rejected');
    assert.equal(result.code, 'SOURCE_UNAVAILABLE');
    assert.ok(logs.some((l) => l.includes('[redacted]')));
    assert.ok(result.diagnostics.some((d) => d.message.includes('for token [redacted]')));
    assert.ok(!JSON.stringify({ result, logs }).includes(secret));
    // A wrong token: the plugin's exception text is redacted as well.
    const wrong = await syncSource(site, 'docs', { registry, publishedPages: NO_PAGES, env: { DOCS_TOKEN: 'wrong-token-value' } });
    assert.equal(wrong.code, 'SOURCE_UNAUTHORIZED', 'a documented code thrown by a plugin is kept');
    assert.match(wrong.message, /unauthorized with token \[redacted\]/);
    // A missing variable is named, never a value.
    const unset = await syncSource(site, 'docs', { registry, publishedPages: NO_PAGES, env: {} });
    assert.equal(unset.code, 'SOURCE_CONFIG_INVALID');
    assert.match(unset.message, /DOCS_TOKEN is not set/);
  });
});

describe('approved HTTP access', () => {
  let server;
  let base;
  let seen;
  before(async () => {
    let flaky = 0;
    seen = [];
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url, 'http://x');
        seen.push({ method: req.method, path: url.pathname, body: Buffer.concat(chunks).toString('utf8'), auth: req.headers.authorization ?? null });
        if (url.pathname === '/ok') return res.end('hello');
        if (url.pathname === '/token') return res.end(JSON.stringify({ received: Buffer.concat(chunks).length }));
        if (url.pathname === '/hop') return res.writeHead(302, { location: '/ok' }).end();
        if (url.pathname === '/away') return res.writeHead(302, { location: 'http://example.com/ok' }).end();
        if (url.pathname === '/loop') return res.writeHead(302, { location: '/loop' }).end();
        if (url.pathname === '/big') return res.end(Buffer.alloc(4096));
        if (url.pathname === '/flaky') {
          flaky += 1;
          return flaky < 2 ? res.writeHead(503, { 'retry-after': '0' }).end() : res.end('recovered');
        }
        return res.writeHead(404).end();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((resolve) => server.close(resolve)));
  const LIMITS = { maxItems: 10, maxPageBytes: 1024, maxMediaBytes: 2048, maxRequests: 50 };
  const make = ({ limits = {}, policy = { allowHosts: ['127.0.0.1'] }, secrets = [] } = {}) =>
    createApprovedFetch({ signal: new AbortController().signal, deadline: Date.now() + 10_000, limits: { ...LIMITS, ...limits }, budget: { requests: 0 }, policy, secrets });

  test('allowlisted local server: same-host redirects (at most 5), bounded bodies, retries; url/redirected kept', async () => {
    const f = make();
    assert.equal(await (await f(`${base}/ok`)).text(), 'hello');
    const hop = await f(`${base}/hop`);
    assert.equal(await hop.text(), 'hello');
    assert.equal(hop.url, `${base}/ok`);
    assert.equal(hop.redirected, true);
    assert.equal(await (await f(`${base}/flaky`)).text(), 'recovered');
    await assert.rejects(f(`${base}/away`), /redirect to another host/);
    await assert.rejects(f(`${base}/loop`), /more than 5 redirects/);
    // redirect: 'manual' returns the 3xx (also one to another host) with its Location, unfollowed.
    const away = await f(`${base}/away`, { redirect: 'manual' });
    assert.equal(away.status, 302);
    assert.equal(away.headers.get('location'), 'http://example.com/ok');
    assert.equal(away.redirected, false);
    assert.equal((await f(`${base}/hop`, { redirect: 'manual' })).status, 302);
    assert.equal(await (await f(`${base}/hop`, { redirect: 'follow' })).text(), 'hello');
    await assert.rejects(f(`${base}/hop`, { redirect: 'error' }), /redirect must be 'follow' or 'manual'/);
    await assert.rejects(f(`${base}/big`), /exceeds 2048 bytes|has 4096 bytes/);
    await assert.rejects(f(base.replace('http://', 'http://user:pw@') + '/ok'), /credentials in the URL/);
    await assert.rejects(f('file:///etc/passwd'), /not http/);
    await assert.rejects(f(`${base}/ok`, { method: 'PUT' }), /only GET, HEAD and POST/);
    await assert.rejects(f(`${base}/ok`, { body: 'x' }), /only POST has a body/);
    await assert.rejects(make({ limits: { maxRequests: 1 } })(`${base}/hop`), /more than 1 requests/);
  });

  test('SSRF: loopback, private, link-local, metadata, IPv6/mapped and rebinding names are refused unless allowlisted', async () => {
    const f = make({ policy: { allowHosts: [] } });
    for (const url of [`${base}/ok`, 'http://10.0.0.1/', 'http://192.168.1.1/', 'http://172.16.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'http://0.0.0.0/', 'http://100.64.0.1/']) {
      await assert.rejects(f(url), /non-public address|link-local or metadata/, url);
    }
    // A name that resolves to a private address (DNS rebinding included: every address is checked, and the connection is pinned to the checked one).
    const rebinding = make({ policy: { allowHosts: [], resolve: async () => [{ address: '8.8.4.4', family: 4 }, { address: '127.0.0.1', family: 4 }] } });
    await assert.rejects(rebinding('http://rebind.test/ok'), /non-public address/);
    // Pinned: the name resolves (once, through the policy) to the allowlisted test server, whatever DNS says.
    let lookups = 0;
    const pinned = make({ policy: { allowHosts: ['pinned.test'], resolve: async () => (lookups++, [{ address: '127.0.0.1', family: 4 }]) } });
    assert.equal(await (await pinned(`${base.replace('127.0.0.1', 'pinned.test')}/ok`)).text(), 'hello');
    assert.equal(lookups, 1);
    // https → http downgrades are refused.
    const { isPublicAddress } = await import('../../dist/sources/approved-fetch.js');
    assert.equal(isPublicAddress('8.8.4.4'), true);
    assert.equal(isPublicAddress('2606:4700::1111'), true);
    const blocked = [
      // IPv4 special-purpose (IANA) and multicast/reserved
      '0.1.2.3', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.31.196.1', '192.52.193.1', '192.88.99.1', '192.168.1.1', '192.175.48.1', '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
      // IPv6 special-purpose (IANA), deprecated site-local, multicast and every embedded-IPv4 form of a private address
      '::', '::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:0:10.0.0.1', '::ffff:0:a00:1', '::10.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1', '100::1', '2001::1', '2001:0:4136:e378::1', '2001:2::1', '2001:10::1', '2001:20::1', '2001:db8::1', '2002:a00:1::1', '3fff::1', '5f00::1', 'fc00::1', 'fd12::1', 'fe80::1', 'febf::1', 'fec0::1', 'feff::1', 'ff02::1',
    ];
    for (const a of blocked) assert.equal(isPublicAddress(a), false, a);
    for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '2a00:1450::1', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1']) assert.equal(isPublicAddress(a), true, a);
  });

  test('POST with a bounded body works; a credentialed request never follows redirects; nothing is logged or echoed in errors', async () => {
    const secret = 'post-secret-token-9';
    const f = make({ secrets: [secret] });
    const answer = await f(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `grant=client&secret=${secret}` });
    assert.equal(answer.status, 200);
    assert.equal(seen.at(-1).method, 'POST');
    await assert.rejects(f(`${base}/token`, { method: 'POST', body: 'x'.repeat(64 * 1024 + 1) }), /request body exceeds/);
    // Credential in the body → the 302 is returned, not followed.
    const viaBody = await f(`${base}/hop`, { method: 'POST', body: `secret=${secret}` });
    assert.equal(viaBody.status, 302);
    // Authorization header → no redirect either.
    const viaHeader = await f(`${base}/hop`, { headers: { Authorization: `Bearer ${secret}` } });
    assert.equal(viaHeader.status, 302);
    // Errors carry no body, header or token.
    const error = await f(`http://10.0.0.1/?token=${secret}`, { headers: { Authorization: `Bearer ${secret}` } }).catch((e) => e);
    assert.ok(!String(error.message).includes(secret));
  });
});
