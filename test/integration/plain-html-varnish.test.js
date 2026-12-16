// Plain HTML URLs behind Varnish (caching and invalidation): both VCL templates record a body's logical page path in X-Cache-Path
// (`/index.plain.html` → `/index`), and a path ban of `/` also bans `/index`. Real
// Varnish 9.0.4 containers (named foliwake-test-varnish-*, removed after the tests), a
// real publisher with the Varnish purger and the real origin.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { createVarnishPurger, renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { ASSET_ADDRESS_VCL } from '../../dist/cdn/varnish-assets.js';
import { startOrigin, startSitesOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { VARNISH_IMAGE } from '../helpers/varnish.js';
import { startSitesVarnish } from '../helpers/varnish-sites.js';
import { PROJECT_ROOT, createWorkspace } from './helpers.js';

const run = (...args) => promisify(execFile)('docker', args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TOKEN = 'plain-html-varnish-test-token';
const ABOUT = (pagePath, text) => `---\nid: about\npath: ${pagePath}\ntitle: About\n---\n\n# About\n\n${text}\n`;
const INDEX_PAGE = '---\nid: index-page\npath: /index\ntitle: Index page\n---\n\n# A real /index page\n';

function request(port, pathname, { method = 'GET', host = 'live', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, cache: res.headers['x-cache'], etag: res.headers.etag, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// A Varnish container whose VCL directory is mounted, so a new VCL can be loaded and
// activated at run time (varnishadm vcl.load / vcl.use), as a deployment reload does.
async function startReloadableVarnish(vcl) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-varnish-plain-'));
  await writeFile(path.join(dir, 'default.vcl'), vcl);
  const name = `foliwake-test-varnish-plain-${randomBytes(4).toString('hex')}`;
  await run('run', '-d', '--name', name, '-p', '127.0.0.1:0:80', '-v', `${dir}:/etc/varnish/conf:ro`, '-e', 'VARNISH_VCL_FILE=/etc/varnish/conf/default.vcl', VARNISH_IMAGE);
  const remove = async () => {
    await run('rm', '-f', name).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  };
  let port;
  for (let i = 0; i < 80 && !port; i++) {
    try {
      port = Number((await run('port', name, '80/tcp')).stdout.trim().split(':').pop());
    } catch {
      await sleep(250);
    }
  }
  let ready = false;
  for (let i = 0; port && i < 80 && !ready; i++) {
    try {
      await request(port, '/__cache-probe');
      ready = true;
    } catch {
      await sleep(250);
    }
  }
  if (!ready) {
    const logs = await run('logs', name).catch((error) => ({ stdout: '', stderr: error.message }));
    await remove();
    throw new Error(`Varnish did not start:\n${logs.stdout}${logs.stderr}`);
  }
  let loaded = 0;
  return {
    port,
    endpoint: `http://127.0.0.1:${port}`,
    async activate(next) {
      const file = `next-${++loaded}.vcl`;
      await writeFile(path.join(dir, file), next);
      await run('exec', name, 'varnishadm', 'vcl.load', `v${loaded}`, `/etc/varnish/conf/${file}`);
      await run('exec', name, 'varnishadm', 'vcl.use', `v${loaded}`);
    },
    remove,
  };
}

// Proxy between Varnish and the origin: hold(path) delays the next response for that path.
function startProxy(targetPort) {
  const held = new Map();
  const server = http.createServer((req, res) => {
    const upstream = http.request({ host: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers: req.headers }, async (up) => {
      const chunks = [];
      for await (const chunk of up) chunks.push(chunk);
      const hold = held.get(req.url);
      if (hold) {
        held.delete(req.url);
        hold.fetched();
        await hold.released;
      }
      res.writeHead(up.statusCode, up.headers);
      res.end(Buffer.concat(chunks));
    });
    upstream.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        hold(pathname) {
          let release;
          let fetched;
          const entry = { released: new Promise((r) => (release = r)) };
          const fetchedPromise = new Promise((r) => (fetched = r));
          entry.fetched = fetched;
          held.set(pathname, entry);
          return { release, fetched: fetchedPromise };
        },
        close: () => new Promise((r) => server.close(r)),
      }),
    ),
  );
}

describe('plain HTML URLs: generated VCL', () => {
  const NORMALISE = 'set beresp.http.X-Cache-Path = regsub(beresp.http.X-Cache-Path, "^((?:/[a-z0-9]+(?:[-_][a-z0-9]+)*)+)\\.plain\\.html$", "\\1");';

  test('default.vcl: plain responses record their page path; a / ban also bans /index', async () => {
    const vcl = await renderVcl({ backendPort: 8080, purgeToken: TOKEN });
    const response = vcl.slice(vcl.indexOf('sub vcl_backend_response'));
    assert.ok(response.includes(`set beresp.http.X-Cache-Path = regsub(bereq.url, "[?#].*$", "");\n`));
    assert.ok(response.indexOf(NORMALISE) > response.indexOf('regsub(bereq.url'), 'normalised after the query is stripped');
    assert.ok(response.indexOf(NORMALISE) < response.indexOf('beresp.uncacheable'), 'for every status, cached 404s included');
    const recv = vcl.slice(vcl.indexOf('sub vcl_recv'), vcl.indexOf('sub vcl_backend_response'));
    assert.match(recv, /ban\("obj\.http\.X-Cache-Path == " \+ req\.http\.X-Ban-Path\);\n\s+if \(req\.http\.X-Ban-Path == "\/"\) \{\n(?:\s+#.*\n)*\s+ban\("obj\.http\.X-Cache-Path == \/index"\);\n\s+\}\n\s+return \(synth\(200, "Banned path"\)\);/);
  });

  test('sites.vcl: the same, and the second ban keeps the site clause', async () => {
    const vcl = await renderSitesVcl({ backendPort: 8080, sites: [{ id: 'a', hosts: ['a.localhost'], purgeToken: TOKEN }] });
    const response = vcl.slice(vcl.indexOf('sub vcl_backend_response'));
    assert.ok(response.indexOf(NORMALISE) > response.indexOf('regsub(bereq.url'));
    assert.ok(response.indexOf(NORMALISE) < response.indexOf('beresp.uncacheable'));
    assert.match(vcl, /if \(req\.http\.X-Ban-Path == "\/"\) \{\n(?:\s+#.*\n)*\s+ban\("obj\.http\.X-Cache-Site == " \+ req\.http\.X-Ban-Site \+ " && obj\.http\.X-Cache-Path == \/index"\);/);
    assert.equal((vcl.match(/ban\(/g) ?? []).length, 4, 'all mutable (query index), all HTML, path, /index — every one with the site clause');
    for (const ban of vcl.match(/ban\(.*\);/g)) assert.match(ban, /obj\.http\.X-Cache-Site == " \+ req\.http\.X-Ban-Site/);
  });

  test('the normalisation is the origin page-path pattern; code and media URLs are untouched', async () => {
    for (const vcl of [await renderVcl({ backendPort: 8080, purgeToken: TOKEN }), await renderSitesVcl({ backendPort: 8080, sites: [{ id: 'a', hosts: ['a.localhost'], purgeToken: TOKEN }] })]) {
      assert.match(vcl, /if \(beresp\.http\.X-Cache-Path !~ "\^\/\(code\|media\)\/"\) \{\n\s+set beresp\.http\.X-Cache-Path = regsub/);
    }
    const pattern = /^((?:\/[a-z0-9]+(?:[-_][a-z0-9]+)*)+)\.plain\.html$/;
    const map = (url) => (/^\/(code|media)\//.test(url) ? url : url.replace(pattern, '$1'));
    assert.equal(map('/questions.plain.html'), '/questions');
    assert.equal(map('/a/b-c.plain.html'), '/a/b-c');
    assert.equal(map('/a/b_c.plain.html'), '/a/b_c');
    assert.equal(map('/index.plain.html'), '/index');
    const untouched = [
      `/code/cd_${'a'.repeat(32)}/x.plain.html`,
      '/code/x.plain.html',
      `/media/${'a'.repeat(64)}.plain.html`,
      '/a.b.plain.html',
      '/.plain.html',
      '/questions',
      '/Questions.plain.html',
      '/_a.plain.html',
    ];
    for (const url of untouched) {
      assert.equal(map(url), url, url);
    }
  });
});

describe('plain HTML URLs behind Varnish (single site)', () => {
  let workspace;
  let store;
  let origin;
  let varnish;
  let publisher;
  const purges = [];
  const cached = (pathname, options) => request(varnish.port, pathname, options);
  const settle = () => publisher.runInvalidations({ wait: true });
  async function warm(pathname) {
    await cached(pathname);
    const res = await cached(pathname);
    assert.equal(res.cache, 'HIT', pathname);
    return res;
  }
  async function publish(pages, what = 'publish') {
    const result = await publisher[what]({ pages, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    await settle();
    return result;
  }

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    origin = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
    varnish = await startReloadableVarnish(await renderVcl({ backendPort: origin.address().port, purgeToken: TOKEN }));
    const purger = createVarnishPurger({ endpoint: varnish.endpoint, token: TOKEN });
    publisher = await createPublisher({
      store,
      dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'),
      cwd: workspace.cwd,
      site: 'test',
      settleDelayMs: 50,
      purger: {
        kind: purger.kind,
        target: purger.target,
        async purge(call) {
          purges.push(call);
          return purger.purge(call);
        },
      },
    });
    assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
    await publish(['home', 'questions', 'help']);
    await sleep(4000); // backend probe
  });

  after(async () => {
    publisher?.close();
    await varnish?.remove();
    await new Promise((r) => (origin ? origin.close(r) : r()));
    await workspace?.remove();
  });

  test('bodies are cached; a page publication evicts its body and query variants, nothing else', async () => {
    const body = await warm('/questions.plain.html');
    const variant = await warm('/questions.plain.html?v=1');
    const page = await warm('/questions');
    const help = await warm('/help.plain.html');
    assert.equal(variant.text, body.text);
    assert.equal(body.headers['cdn-cache-control'], undefined, 'CDN directive not forwarded');
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Can I study in a tunnel?');
    purges.length = 0;
    await publish(['questions']);
    assert.deepEqual([...new Set(purges.flatMap((p) => p.urls ?? []))], ['/questions'], 'the publisher still sends logical paths only');
    for (const url of ['/questions.plain.html', '/questions.plain.html?v=1', '/questions']) {
      const res = await cached(url);
      assert.equal(res.cache, 'MISS', url);
      assert.match(res.text, /Can I study in a tunnel\?/, url);
    }
    assert.notEqual((await cached('/questions')).etag, page.etag);
    const unrelated = await cached('/help.plain.html');
    assert.equal(unrelated.cache, 'HIT');
    assert.equal(unrelated.etag, help.etag);
  });

  test('a cached 404 body is evicted when the page is published; rename and unpublish evict old and new paths', async () => {
    const missing = await warm('/about.plain.html');
    assert.equal(missing.status, 404);
    await workspace.write('content/about.md', ABOUT('/about', 'About, version 1'));
    await publish(['about']);
    const created = await cached('/about.plain.html');
    assert.equal(created.status, 200);
    assert.match(created.text, /About, version 1/);

    await warm('/about.plain.html');
    const target = await warm('/about-us.plain.html');
    assert.equal(target.status, 404);
    await workspace.write('content/about.md', ABOUT('/about-us', 'About, renamed'));
    purges.length = 0;
    await publish(['about']);
    assert.deepEqual([...new Set(purges.flatMap((p) => p.urls ?? []))].sort(), ['/about', '/about-us']);
    assert.equal((await cached('/about.plain.html')).status, 404, 'old path evicted');
    const renamed = await cached('/about-us.plain.html');
    assert.equal(renamed.status, 200, 'new path evicted');
    assert.match(renamed.text, /About, renamed/);

    await warm('/about-us.plain.html');
    await publish(['about'], 'unpublish');
    assert.equal((await cached('/about-us.plain.html')).status, 404);
  });

  test('root/index transitions: a cached root body is evicted when /index appears, / changes or /index goes away', async () => {
    const root = await warm('/index.plain.html');
    assert.equal(root.status, 200);
    assert.match(root.text, /<h1>Welcome<\/h1>/);
    // Create /index while / exists: the cached root body becomes 409 (not cached).
    await workspace.write('content/index-page.md', INDEX_PAGE);
    await publish(['index-page']);
    const ambiguous = await cached('/index.plain.html');
    assert.equal(ambiguous.status, 409);
    assert.equal((await cached('/index.plain.html')).cache, 'MISS', 'the 409 is never stored');
    // Remove /index: the root body again.
    await publish(['index-page'], 'unpublish');
    const back = await warm('/index.plain.html');
    assert.equal(back.status, 200);
    assert.equal(back.etag, root.etag);
    // A change of / evicts /index.plain.html (second ban), with query variants.
    await warm('/index.plain.html?x=1');
    await workspace.replace('content/index.md', '# Welcome', '# Welcome, version 2');
    purges.length = 0;
    await publish(['home']);
    assert.deepEqual([...new Set(purges.flatMap((p) => p.urls ?? []))], ['/']);
    for (const url of ['/index.plain.html', '/index.plain.html?x=1']) {
      const res = await cached(url);
      assert.equal(res.cache, 'MISS', url);
      assert.match(res.text, /Welcome, version 2/, url);
    }
  });

  test('promoting new code (all-HTML ban) evicts bodies too; their ETag follows the code (plain/2)', async () => {
    const before = await warm('/help.plain.html');
    await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* code B */\n`);
    await workspace.commit('Code B');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    purges.length = 0;
    const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(promoted.state));
    await settle();
    assert.ok(purges.every((p) => p.allHtml === true));
    const after = await cached('/help.plain.html');
    assert.equal(after.cache, 'MISS');
    assert.notEqual(after.etag, before.etag);
    assert.equal(after.headers['x-code-release'], prepared.codeRelease, 'the header passes the cache');
  });
});

describe('plain HTML URLs: rollout on an existing cache (old VCL → new VCL)', () => {
  let workspace;
  let store;
  let origin;
  let proxy;
  let varnish;
  let publisher;
  let newVcl;
  const cached = (pathname, options) => request(varnish.port, pathname, options);
  const ban = (headers) => request(varnish.port, '/', { method: 'BAN', headers: { 'X-Purge-Token': TOKEN, ...headers } });

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    origin = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
    proxy = await startProxy(origin.address().port);
    // The template before this change (fixed copy of config/varnish/default.vcl.template
    // from before plain URLs).
    const oldTemplate = await readFile(path.join(PROJECT_ROOT, 'test/fixtures/varnish/default-before-plain-urls.vcl.template'), 'utf8');
    assert.doesNotMatch(oldTemplate, /plain/, 'the fixture predates plain URLs');
    const substitute = (template) =>
      template
        .replaceAll('@BACKEND_HOST@', 'host.docker.internal')
        .replaceAll('@BACKEND_PORT@', String(proxy.port))
        .replaceAll('@PURGE_TOKEN@', TOKEN)
        .replace(/^@SLICE_[A-Z]+@\n/gm, '') // no storage for slices is named here
        .replace('@ASSET_ADDRESS@', () => ASSET_ADDRESS_VCL);
    newVcl = await renderVcl({ backendPort: proxy.port, purgeToken: TOKEN });
    assert.equal(substitute(await readFile(path.join(PROJECT_ROOT, 'config/varnish/default.vcl.template'), 'utf8')), newVcl);
    varnish = await startReloadableVarnish(substitute(oldTemplate));
    publisher = await createPublisher({ store, dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'), cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
    assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' })).state));
    await sleep(4000);
  });

  after(async () => {
    publisher?.close();
    await varnish?.remove();
    await proxy?.close();
    await new Promise((r) => (origin ? origin.close(r) : r()));
    await workspace?.remove();
  });

  test('an old-VCL object survives path bans; only the second all-HTML ban after the drain completes the migration', async () => {
    // Stored under the old VCL: X-Cache-Path is the raw URL.
    await cached('/help.plain.html');
    assert.equal((await cached('/help.plain.html')).cache, 'HIT');
    // A request that started under the old VCL is still in flight at activation.
    const held = proxy.hold('/questions.plain.html');
    const inFlight = cached('/questions.plain.html');
    await held.fetched;
    await varnish.activate(newVcl);
    assert.equal((await ban({ 'X-Ban-All-Html': '1' })).status, 200, 'first migration ban');
    assert.equal((await cached('/help.plain.html')).cache, 'MISS', 'the first ban removed objects stored before it');
    held.release(); // the old-VCL request stores its (unnormalised) object after the first ban
    assert.equal((await inFlight).status, 200);
    assert.equal((await cached('/questions.plain.html')).cache, 'HIT');
    assert.equal((await ban({ 'X-Ban-Path': '/questions' })).status, 200);
    assert.equal((await cached('/questions.plain.html')).cache, 'HIT', 'a path ban misses the old-VCL object');
    // After the drain: the second all-HTML ban removes it; path bans work from then on.
    assert.equal((await ban({ 'X-Ban-All-Html': '1' })).status, 200, 'second migration ban');
    assert.equal((await cached('/questions.plain.html')).cache, 'MISS');
    assert.equal((await cached('/questions.plain.html')).cache, 'HIT');
    assert.equal((await ban({ 'X-Ban-Path': '/questions' })).status, 200);
    assert.equal((await cached('/questions.plain.html')).cache, 'MISS', 'a new-VCL object is evicted by its page path');
  });
});

describe('plain HTML URLs behind Varnish (sites.vcl)', () => {
  const HOSTS = { a: ['a.localhost'], b: ['b.localhost'] };
  const site = {};
  let origin;
  let varnish;
  const cached = (id, pathname) => request(varnish.port, pathname, { host: HOSTS[id][0] });
  const ban = (id, headers) => request(varnish.port, '/', { method: 'BAN', host: HOSTS[id][0], headers: { 'X-Purge-Token': varnish.tokens[id], ...headers } });
  async function warm(id, pathname) {
    await cached(id, pathname);
    const res = await cached(id, pathname);
    assert.equal(res.cache, 'HIT', `${id} ${pathname}`);
    return res;
  }

  before(async () => {
    for (const id of ['a', 'b']) {
      const workspace = await createWorkspace();
      await workspace.replace('content/index.md', '# Welcome', `# Welcome to ${id}`);
      await workspace.commit(`Site ${id}`);
      const store = createMemoryStore();
      const publisher = await createPublisher({ store, dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'), cwd: workspace.cwd, site: id, settleDelayMs: 5 });
      assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
      assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'help'], requestedBy: 'test' })).state));
      site[id] = { workspace, store, publisher };
    }
    origin = await startSitesOrigin({
      channel: 'live',
      port: 0,
      sites: Object.entries(site).map(([id, s]) => ({ id, store: s.store, liveHosts: HOSTS[id], previewBaseHost: `preview.${id}.localhost` })),
      log() {},
    });
    varnish = await startSitesVarnish({ backendPort: origin.address().port, sites: Object.keys(site).map((id) => ({ id, hosts: HOSTS[id] })) });
    await varnish.waitForProbe();
  });

  after(async () => {
    for (const s of Object.values(site)) {
      s.publisher.close();
      await s.workspace.remove();
    }
    await varnish?.remove();
    await new Promise((r) => (origin ? origin.close(r) : r()));
  });

  test('bodies are cached per site; path and / bans evict only the banning site', async () => {
    const a = await warm('a', '/index.plain.html');
    const b = await warm('b', '/index.plain.html');
    assert.match(a.text, /Welcome to a/);
    assert.match(b.text, /Welcome to b/);
    assert.equal(a.headers['x-foliwake-site'], 'a');
    await warm('a', '/help.plain.html');
    await warm('b', '/help.plain.html');

    assert.equal((await ban('a', { 'X-Ban-Path': '/' })).status, 200);
    assert.equal((await cached('a', '/index.plain.html')).cache, 'MISS', 'a: root body evicted by the / ban');
    assert.equal((await cached('b', '/index.plain.html')).cache, 'HIT', 'b untouched');
    assert.equal((await cached('a', '/help.plain.html')).cache, 'HIT');

    assert.equal((await ban('a', { 'X-Ban-Path': '/help' })).status, 200);
    assert.equal((await cached('a', '/help.plain.html')).cache, 'MISS');
    assert.equal((await cached('b', '/help.plain.html')).cache, 'HIT');

    // A cached 404 body; the page is then published and its path banned (what A's purger sends).
    const missing = await warm('a', '/about.plain.html');
    assert.equal(missing.status, 404);
    await site.a.workspace.write('content/about.md', '---\nid: about\npath: /about\ntitle: About\n---\n\n# About site a\n');
    assert.ok(['committed', 'done'].includes((await site.a.publisher.publish({ pages: ['about'], requestedBy: 'test' })).state));
    assert.equal((await cached('a', '/about.plain.html')).status, 404, 'still the cached 404 before the ban');
    assert.equal((await ban('a', { 'X-Ban-Path': '/about' })).status, 200);
    const published = await cached('a', '/about.plain.html');
    assert.equal(published.status, 200, 'cached 404 evicted by its page path');
    assert.match(published.text, /About site a/);

    await warm('a', '/help.plain.html');
    assert.equal((await ban('b', { 'X-Ban-All-Html': '1' })).status, 200);
    assert.equal((await cached('b', '/help.plain.html')).cache, 'MISS');
    assert.equal((await cached('a', '/help.plain.html')).cache, 'HIT', 'all-HTML ban is site-scoped');
  });
});
