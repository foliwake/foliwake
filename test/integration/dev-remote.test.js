// `foliwake dev --remote`: remote page content in the local shell, media
// proxying, redirects, errors without fallback, compatibility checks, the
// proxy boundary and credential handling, against fake remote origins that
// record every request.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import { startRemoteDevServer } from '../../dist/server/remote-dev.js';
import { readRemoteCredential, redactor, resolveRemoteTarget } from '../../dist/server/remote-config.js';
import { PROJECT_ROOT, createWorkspace } from './helpers.js';
import { PASSWORD, PNG, PNG_HASH, USERNAME, rawRequest, startFakeRemote } from './remote-helpers.js';

const ENV = 'FOLIWAKE_TEST_REMOTE_PASSWORD';
const ENCODED = Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64');
const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function target(remote, channel = 'preview', auth = { type: 'basic', username: USERNAME, passwordEnv: ENV }) {
  return { channel, origin: remote.origin, auth, from: 'test' };
}

async function startRemoteDev(workspace, tgt, { password = PASSWORD, liveReload = false } = {}) {
  const logs = [];
  const credential = readRemoteCredential(tgt, { [ENV]: password });
  const server = await startRemoteDevServer({
    cwd: workspace.cwd,
    port: 0,
    target: tgt,
    authorization: credential.authorization,
    redact: redactor(credential.secrets),
    log: (text) => logs.push(text),
    timeoutMs: 3000,
    liveReload,
  });
  const { port } = server.address();
  return {
    server,
    logs,
    port,
    origin: `http://127.0.0.1:${port}`,
    get: (pathname, init = {}) => fetch(`http://127.0.0.1:${port}${pathname}`, { redirect: 'manual', ...init }),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await server.stopped;
    },
  };
}

function assertNoSecret(text, where) {
  assert.ok(!text.includes(PASSWORD), `password in ${where}`);
  assert.ok(!text.includes(ENCODED), `encoded credential in ${where}`);
}

function assertNoSecretHeaders(res, where) {
  for (const [name, value] of res.headers) {
    assertNoSecret(value, `${where} header ${name}`);
    assert.notEqual(name, 'authorization', where);
    assert.notEqual(name, 'www-authenticate', where);
    assert.notEqual(name, 'set-cookie', where);
    assert.ok(!name.startsWith('access-control-'), `${where}: CORS header ${name}`);
  }
}

const ARTICLE = `<article class="article"><h1>Remote article</h1>
<p>Text from the remote site.</p>
<figure><img src="/media/${PNG_HASH}.png" alt="Dish" width="1" height="1"></figure>
<div data-component="hero" class="hero"><h2>Hero</h2></div>
</article>`;

describe('dev --remote against a fake origin', () => {
  let workspace;
  let remote;
  let other;
  let dev;
  const responses = [];

  before(async () => {
    workspace = await createWorkspace();
    remote = await startFakeRemote();
    other = await startFakeRemote({ auth: null, name: 'other' });
    other.route('/steal', { status: 200, body: 'stolen' });
    remote.page('/articles', { body: ARTICLE, title: 'Articles &amp; more', lang: 'en' });
    remote.page('/es/articles', { body: '<h1>Artículos</h1>', title: 'Artículos', lang: 'es' });
    remote.route(`/media/${PNG_HASH}.png`, { status: 200, headers: { 'Content-Type': 'image/png', 'Set-Cookie': 'x=1', 'Cache-Control': 'public, max-age=31536000, immutable' }, body: PNG });
    remote.route('/', { status: 302, headers: { Location: `${remote.origin}/articles` } });
    remote.route('/relative', { status: 308, headers: { Location: '/articles?from=relative' } });
    remote.route('/away', { status: 302, headers: { Location: `${other.origin}/steal` } });
    remote.route('/double', { status: 302, headers: { Location: `${remote.origin}//external.example/path` } });
    remote.route(`/media/${'c'.repeat(64)}.png`, { status: 302, headers: { Location: `${remote.origin}//external.example/media.png` } });
    remote.route('/conflict', { status: 409, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!doctype html><html><head><title>x</title></head><body><h1>Incompatible preview</h1><p>Component carousel is not declared by cd_x.</p></body></html>' });
    remote.route('/broken', { status: 503, headers: { 'Content-Type': 'text/plain' }, body: 'upstream down' });
    remote.page('/contract', { body: '<p>Older contract</p>', contract: 1 });
    remote.page('/carousel', { body: '<p>Before</p><div data-component="carousel"><p>Slide</p></div><section data-component="hero"><h2>Hero</h2></section>' });
    remote.route('/plain', { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{}' });
    remote.route('/nomain', { status: 200, headers: { 'Content-Type': 'text/html' }, body: '<!doctype html><html><body><p>no main</p></body></html>' });
    dev = await startRemoteDev(workspace, target(remote));
  });

  after(async () => {
    await dev?.close();
    await remote?.close();
    await other?.close();
    await workspace?.remove();
    // No response and no log line ever carried the credential.
    for (const { where, text } of responses) assertNoSecret(text, where);
    for (const line of dev?.logs ?? []) assertNoSecret(line, 'log');
  });

  async function page(pathname, init) {
    const res = await dev.get(pathname, init);
    const text = await res.text();
    responses.push({ where: pathname, text });
    assertNoSecretHeaders(res, pathname);
    return { res, text };
  }

  test('a page comes back in the local shell; deployed code is never requested', async () => {
    const before = remote.requests.length;
    const { res, text } = await page('/articles?page=2&sort=new', { headers: { Cookie: 'session=browser', 'Accept-Language': 'es-ES,es;q=0.9', Referer: 'http://evil.example/' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(res.headers.get('x-preview-release'), `sr_${'1'.repeat(32)}`);
    assert.equal(res.headers.get('x-code-release'), `cd_${'2'.repeat(32)}`);
    assert.equal(res.headers.get('strict-transport-security'), null);
    assert.match(text, /<html lang="en" data-env="local" data-html-contract="2">/);
    assert.match(text, /<link rel="stylesheet" href="\/styles\/styles.css">/);
    assert.match(text, /<script type="module" src="\/scripts\/components.js"><\/script>/);
    assert.doesNotMatch(text, /\/code\//);
    assert.match(text, /<title>Articles &amp; more<\/title>/);
    assert.match(text, /<meta name="description" content="From the remote site">/);
    assert.match(text, /<h1>Remote article<\/h1>/);
    assert.match(text, new RegExp(`<img src="/media/${PNG_HASH}.png"`));
    assert.doesNotMatch(text, /data-foliwake-dev-banner/, 'compatible page: no banner');

    const seen = remote.requests.slice(before);
    assert.equal(seen.length, 1);
    const [request] = seen;
    assert.equal(request.method, 'GET');
    assert.equal(request.url, '/articles?page=2&sort=new');
    assert.equal(request.headers.authorization, `Basic ${ENCODED}`);
    assert.equal(request.headers['user-agent'], 'foliwake-dev');
    assert.equal(request.headers['cache-control'], 'no-cache');
    assert.equal(request.headers['accept-language'], 'es-ES,es;q=0.9');
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers.referer, undefined);
    assert.equal(request.headers.host, new URL(remote.origin).host);
  });

  test('languages and paths are preserved (/es/…)', async () => {
    const { res, text } = await page('/es/articles');
    assert.equal(res.status, 200);
    assert.match(text, /<html lang="es" data-env="local"/);
    assert.match(text, /<h1>Artículos<\/h1>/);
  });

  test('/code/… is refused locally and never fetched', async () => {
    const res = await dev.get('/code/cd_0123456789abcdef0123456789abcdef/scripts/components.js');
    assert.equal(res.status, 404);
    assert.match(await res.text(), /Deployed code is never loaded in local development/);
    assert.equal(remote.seen('/code').length, 0);
  });

  test('local code is served from the checkout, not the remote site', async () => {
    const before = remote.requests.length;
    const res = await dev.get('/styles/styles.css');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), await workspace.read('styles/styles.css'));
    assert.equal((await dev.get('/scripts/components.js')).status, 200);
    assert.equal((await dev.get('/components/components.json')).status, 200);
    assert.equal((await dev.get('/components/nope.js')).status, 404);
    assert.equal(remote.requests.length, before);
  });

  test('content-addressed media is proxied with a short browser cache', async () => {
    const res = await dev.get(`/media/${PNG_HASH}.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('cache-control'), 'private, max-age=300');
    assert.equal(res.headers.get('set-cookie'), null);
    assertNoSecretHeaders(res, 'media');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
    const head = await dev.get(`/media/${PNG_HASH}.png`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const last = remote.requests.at(-1);
    assert.equal(last.method, 'GET', 'HEAD becomes a remote GET');
    assert.match(last.headers.accept, /^image\//);
  });

  test('HEAD of a page is a remote GET without a local body', async () => {
    const res = await dev.get('/articles', { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
    assert.equal(remote.requests.at(-1).method, 'GET');
    assert.equal(remote.requests.at(-1).url, '/articles');
  });

  test('a same-origin redirect becomes a local redirect to the same path', async () => {
    const res = await dev.get('/');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/articles');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const relative = await dev.get('/relative');
    assert.equal(relative.status, 302);
    assert.equal(relative.headers.get('location'), '/articles?from=relative');
  });

  test('a cross-origin redirect is refused; the other origin receives nothing', async () => {
    const { res, text } = await page('/away');
    assert.equal(res.status, 502);
    assert.match(text, /Redirect to another origin refused/);
    assert.match(text, new RegExp(other.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(other.requests.length, 0);
  });

  test('a same-origin redirect to a //host path is refused, never a network-path Location (page and media)', async () => {
    const { res, text } = await page('/double');
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('location'), null);
    assert.match(text, /Redirect to an unsafe path refused/);
    const media = await dev.get(`/media/${'c'.repeat(64)}.png`);
    assert.equal(media.status, 502);
    assert.equal(media.headers.get('location'), null);
    assert.match(await media.text(), /unsafe path/);
  });

  test('404 is shown in the local shell with a banner', async () => {
    const { res, text } = await page('/missing');
    assert.equal(res.status, 404);
    assert.match(text, /data-env="local"/);
    assert.match(text, /data-foliwake-dev-banner/);
    assert.match(text, /has no page at \/missing \(HTTP 404\)/);
  });

  test('409 is shown with the remote explanation', async () => {
    const { res, text } = await page('/conflict');
    assert.equal(res.status, 409);
    assert.match(text, /Incompatible preview/);
    assert.match(text, /Component carousel is not declared by cd_x\./);
  });

  test('5xx is "preview unavailable", nothing else is tried', async () => {
    const before = remote.requests.length;
    const { res, text } = await page('/broken');
    assert.equal(res.status, 502);
    assert.match(text, /preview unavailable at http:\/\/127\.0\.0\.1:\d+: HTTP 503/);
    assert.match(text, /no fallback to live/);
    assert.equal(remote.requests.length, before + 1);
  });

  test('a contract mismatch is named with both values; the content stays readable', async () => {
    const { res, text } = await page('/contract');
    assert.equal(res.status, 200);
    assert.match(text, /data-foliwake-dev-banner/);
    assert.match(text, /REMOTE_CONTRACT_MISMATCH/);
    assert.match(text, /HTML contract 1, this Foliwake engine renders contract 2/);
    assert.match(text, /components\/components\.json has htmlContract 2, the remote page uses 1/);
    assert.match(text, /<p>Older contract<\/p>/);
    assert.match(text, /<script type="application\/json" data-foliwake-dev-problems>\[/);
    assert.ok(dev.logs.some((line) => /\/contract: the local frontend cannot render this preview page/.test(line)));
  });

  test('an undeclared component is listed; declared ones are not', async () => {
    const { res, text } = await page('/carousel');
    assert.equal(res.status, 200);
    assert.match(text, /CODE_COMPONENT_NOT_DECLARED/);
    assert.match(text, /component &quot;carousel&quot;/);
    assert.doesNotMatch(text, /component &quot;hero&quot;/);
    assert.match(text, /<div data-component="carousel"><p>Slide<\/p><\/div>/);
    // The local shell links the local stylesheet of the declared component only.
    assert.deepEqual([...text.matchAll(/<link rel="stylesheet" href="([^"]+)"( data-component-css="[^"]+")?>/g)].map((m) => m[0]), [
      '<link rel="stylesheet" href="/styles/styles.css">',
      '<link rel="stylesheet" href="/components/hero/hero.css" data-component-css="hero">',
    ]);
  });

  test('a missing asset of a used component is reported', async () => {
    const file = 'components/hero/hero.css';
    const original = await workspace.read(file);
    const { rm } = await import('node:fs/promises');
    await rm(workspace.file(file));
    try {
      const { text } = await page('/articles');
      assert.match(text, /CODE_ASSET_MISSING/);
      assert.match(text, /components\/hero\/hero\.css/);
    } finally {
      await workspace.write(file, original);
    }
  });

  test('non-HTML and non-Foliwake documents are explained', async () => {
    assert.match((await page('/plain')).text, /not an HTML page/);
    assert.match((await page('/nomain')).text, /has no &lt;main&gt; element/);
  });

  test('proxy boundary: refused requests never reach the remote site', async () => {
    const before = remote.requests.length;
    const port = dev.port;
    const cases = [
      [{ headers: { host: 'evil.example' } }, 421],
      [{ headers: { host: `evil.example:${port}` } }, 421],
      [{ headers: { host: `127.0.0.1:${port + 1}` } }, 421],
      [{ headers: { host: '127.0.0.1' } }, 421],
      [{ path: '/articles', headers: { origin: 'http://evil.example' } }, 403],
      [{ path: '/articles', headers: { origin: 'null' } }, 403],
      [{ path: '/articles', headers: { origin: `http://localhost:${port}` } }, 403],
      [{ method: 'POST', path: '/articles' }, 405],
      [{ method: 'PUT', path: '/articles' }, 405],
      [{ method: 'OPTIONS', path: '/articles' }, 405],
      [{ path: '/../etc/passwd' }, 404],
      [{ path: '/articles/../../x' }, 404],
      [{ path: '/a%2fb' }, 404],
      [{ path: '/a%2Fb' }, 404],
      [{ path: '/a%5cb' }, 404],
      [{ path: '/a%00b' }, 404],
      [{ path: '//evil.example/x' }, 404],
      [{ path: '/.git/config' }, 404],
      [{ path: '/articles//x' }, 404],
      [{ path: '/media/images/dish.jpg' }, 404],
      [{ path: `/media/${PNG_HASH}.svg` }, 404],
      [{ path: `/media/${PNG_HASH.toUpperCase()}.png` }, 404],
      [{ path: `/media/${PNG_HASH}.png/x` }, 404],
      [{ path: `/media/${'a'.repeat(63)}.png` }, 404],
      [{ path: '/media/%2e%2e/secret' }, 404],
      [{ path: '/_dev/anything' }, 404],
      [{ path: '/_dev/events' }, 404],
      [{ path: `/${'a'.repeat(3000)}` }, 404],
    ];
    for (const [request, status] of cases) {
      const res = await rawRequest(port, request);
      assert.equal(res.status, status, JSON.stringify(request).slice(0, 200));
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    }
    assert.equal(remote.requests.length, before, JSON.stringify(remote.requests.slice(before).map((r) => r.url)));
    // Same-origin requests with an Origin header are fine.
    const same = await rawRequest(port, { path: '/articles', headers: { origin: `http://127.0.0.1:${port}` } });
    assert.equal(same.status, 200);
    const localhost = await rawRequest(port, { path: '/articles', headers: { host: `localhost:${port}` } });
    assert.equal(localhost.status, 200);
  });

  test('diagnostics name the target and the variable, never the value', async () => {
    const { res, text } = await page('/_dev/diagnostics');
    assert.equal(res.status, 200);
    assert.match(text, /Remote preview: http:\/\/127\.0\.0\.1:\d+/);
    assert.match(text, new RegExp(`password from ${ENV}`));
  });
});

describe('dev --remote: authentication and availability', () => {
  let workspace;
  before(async () => {
    workspace = await createWorkspace();
  });
  after(async () => {
    await workspace?.remove();
  });

  test('401 → authentication error naming the variable, not the value', async () => {
    const remote = await startFakeRemote();
    remote.page('/articles', { body: '<p>x</p>' });
    const wrong = 'Wrong-Password-For-Test-000';
    const dev = await startRemoteDev(workspace, target(remote), { password: wrong });
    try {
      const res = await dev.get('/articles');
      const text = await res.text();
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), null, 'no browser login prompt');
      assert.equal(res.headers.get('set-cookie'), null);
      assert.match(text, new RegExp(`authentication failed for preview at ${remote.origin.replace(/\./g, '\\.')} \\(HTTP 401\\): check ${ENV}`));
      assert.ok(!text.includes(wrong));
      assert.ok(dev.logs.every((line) => !line.includes(wrong) && !line.includes(Buffer.from(`${USERNAME}:${wrong}`).toString('base64'))));
      const media = await dev.get(`/media/${PNG_HASH}.png`);
      assert.equal(media.status, 401);
      assert.match(await media.text(), new RegExp(ENV));
    } finally {
      await dev.close();
      await remote.close();
    }
  });

  test('remote down → "preview unavailable"; live is never tried', async () => {
    const live = await startFakeRemote({ name: 'live' });
    live.page('/articles', { body: '<p>live</p>' });
    const down = await startFakeRemote();
    const downOrigin = down.origin;
    await down.close();
    const dev = await startRemoteDev(workspace, { channel: 'preview', origin: downOrigin, auth: { type: 'basic', username: USERNAME, passwordEnv: ENV }, from: 'test' });
    try {
      const res = await dev.get('/articles');
      const text = await res.text();
      assert.equal(res.status, 502);
      assert.match(text, /preview unavailable at http:\/\/127\.0\.0\.1:\d+: ECONNREFUSED/);
      assert.match(text, /no fallback to live/);
      assert.equal(live.requests.length, 0);
    } finally {
      await dev.close();
      await live.close();
    }
  });

  test('a stalled remote times out as unavailable', async () => {
    const remote = await startFakeRemote();
    remote.route('/slow', () => {}); // never answers
    const logs = [];
    const credential = readRemoteCredential(target(remote), { [ENV]: PASSWORD });
    const server = await startRemoteDevServer({ cwd: workspace.cwd, port: 0, target: target(remote), authorization: credential.authorization, log: (t) => logs.push(t), timeoutMs: 300 });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/slow`);
      assert.equal(res.status, 502);
      assert.match(await res.text(), /preview unavailable .*no answer within the time limit/);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await remote.close();
    }
  });

  test('a browser disconnect closes the request to the remote site; so does stopping the server', async () => {
    const remote = await startFakeRemote();
    const open = [];
    remote.route('/hang', (req, res) => {
      const entry = { closed: false };
      open.push(entry);
      res.on('close', () => (entry.closed = true));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.write('<!doctype html><html><body><main>'); // the body never ends
    });
    const dev = await startRemoteDev(workspace, target(remote));
    const waitFor = async (predicate) => {
      for (let i = 0; i < 200 && !predicate(); i++) await sleep(10);
      assert.ok(predicate(), 'condition not reached');
    };
    const request = (pathname) => {
      const req = http.get({ host: '127.0.0.1', port: dev.port, path: pathname });
      req.on('error', () => {});
      return req;
    };
    const browsers = [];
    let closing = null;
    try {
      browsers.push(request('/hang'));
      await waitFor(() => open.length === 1);
      await sleep(50);
      assert.equal(open[0].closed, false);
      browsers[0].destroy();
      await waitFor(() => open[0].closed);
      browsers.push(request('/hang'));
      await waitFor(() => open.length === 2);
      closing = dev.close();
      await waitFor(() => open[1].closed);
    } finally {
      for (const browser of browsers) browser.destroy();
      dev.server.closeAllConnections?.();
      await (closing ?? dev.close());
      await remote.close();
    }
  });
});

describe('dev --remote command line', () => {
  let workspace;
  let preview;
  let live;
  before(async () => {
    workspace = await createWorkspace();
    preview = await startFakeRemote({ name: 'preview' });
    live = await startFakeRemote({ name: 'live' });
    preview.page('/articles', { body: '<h1>Preview articles</h1>' });
    live.page('/articles', { body: '<h1>Live articles</h1>' });
    await writeFile(
      workspace.file('foliwake.remote.json'),
      JSON.stringify({
        version: 2,
        site: 'demo',
        preview: { url: preview.origin, auth: { type: 'basic', username: USERNAME, passwordEnv: ENV } },
        live: { url: live.origin, auth: { type: 'basic', username: USERNAME, passwordEnv: ENV } },
      }),
    );
  });
  after(async () => {
    await preview?.close();
    await live?.close();
    await workspace?.remove();
  });

  // Starts the real CLI in the workspace; resolves once it prints its URL.
  function startCli(args, env) {
    const child = spawn(process.execPath, [CLI, 'dev', ...args], { cwd: workspace.cwd, env: { ...process.env, FOLIWAKE_CONFIG: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (c) => (output += c));
    child.stderr.on('data', (c) => (output += c));
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no URL: ${output}`)), 15000);
      const check = () => {
        const match = /Open http:\/\/127\.0\.0\.1:(\d+)\//.exec(output);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      };
      child.stdout.on('data', check);
      exited.then(() => {
        clearTimeout(timer);
        reject(new Error(`exited: ${output}`));
      });
    });
    ready.catch(() => {}); // awaited only by the tests that expect a start
    return { child, ready, exited, output: () => output };
  }

  test('--remote live uses only the live URL', async () => {
    const cli = startCli(['--remote', 'live', '--port', '0'], { [ENV]: PASSWORD });
    try {
      const port = await cli.ready;
      const res = await fetch(`http://127.0.0.1:${port}/articles`);
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.match(text, /Live articles/);
      assert.equal(res.headers.get('x-foliwake-remote'), 'live');
      assert.equal(preview.requests.length, 0);
      assert.equal(live.seen('/articles').length, 1);
      assert.match(cli.output(), new RegExp(`Remote live: ${live.origin.replace(/\./g, '\\.')}`));
    } finally {
      cli.child.kill('SIGTERM');
      await cli.exited;
    }
    assertNoSecret(cli.output(), 'CLI output');
  });

  test('--remote alone means preview', async () => {
    const before = live.requests.length;
    const cli = startCli(['--remote', '--port', '0', '--watch'], { [ENV]: PASSWORD });
    try {
      const port = await cli.ready;
      const text = await (await fetch(`http://127.0.0.1:${port}/articles`)).text();
      assert.match(text, /Preview articles/);
      assert.match(text, /\/_dev\/reload\.js/);
      assert.equal(live.requests.length, before);
    } finally {
      cli.child.kill('SIGTERM');
      await cli.exited;
    }
    assertNoSecret(cli.output(), 'CLI output');
  });

  test('a missing password variable is refused at start; nothing is contacted', async () => {
    const before = preview.requests.length + live.requests.length;
    const cli = startCli(['--remote', '--port', '0'], { [ENV]: '' });
    assert.equal(await cli.exited, 2);
    assert.match(cli.output(), new RegExp(`${ENV} is not set`));
    assert.equal(preview.requests.length + live.requests.length, before);
  });

  test('a secret in foliwake.remote.json is refused', async () => {
    const original = await workspace.read('foliwake.remote.json');
    await writeFile(workspace.file('foliwake.remote.json'), JSON.stringify({ version: 2, site: 'demo', preview: { url: preview.origin, auth: { type: 'basic', username: USERNAME, passwordEnv: ENV, password: 'x' } } }));
    try {
      const cli = startCli(['--remote', '--port', '0'], { [ENV]: PASSWORD });
      assert.equal(await cli.exited, 2);
      assert.match(cli.output(), /looks like a stored secret/);
    } finally {
      await writeFile(workspace.file('foliwake.remote.json'), original);
    }
  });

  test('--remote-url with --remote-auth-user/--remote-auth-env needs no file', async () => {
    const t = await resolveRemoteTarget({ channel: 'preview', url: `${preview.origin}/`, authEnv: ENV, authUser: USERNAME }, '/nonexistent');
    assert.deepEqual(t, { channel: 'preview', origin: preview.origin, auth: { type: 'basic', username: USERNAME, passwordEnv: ENV }, from: '--remote-url' });
  });
});

describe('dev --remote --watch: code watching mode', () => {
  test('remote mode uses the same watcher and precedence: --no-watch-polling beats FOLIWAKE_WATCH_POLLING', async () => {
    const workspace = await createWorkspace();
    const remote = await startFakeRemote();
    const saved = process.env.FOLIWAKE_WATCH_POLLING;
    process.env.FOLIWAKE_WATCH_POLLING = '1';
    let dev;
    try {
      dev = await startRemoteDev(workspace, target(remote), { liveReload: { debounceMs: 200, codePollingIntervalMs: 100, polling: false } });
      assert.ok(dev.logs.some((line) => line.includes('code watching: native events (--no-watch-polling; overrides FOLIWAKE_WATCH_POLLING')), dev.logs.join('\n'));
    } finally {
      if (saved === undefined) delete process.env.FOLIWAKE_WATCH_POLLING;
      else process.env.FOLIWAKE_WATCH_POLLING = saved;
      await dev?.close();
      await remote.close();
      await workspace.remove();
    }
  });
});

describe('dev --remote --watch', () => {
  let workspace;
  let remote;
  let dev;
  before(async () => {
    workspace = await createWorkspace();
    remote = await startFakeRemote();
    remote.page('/articles', { body: '<h1>Watched</h1>' });
    remote.page('/carousel', { body: '<div data-component="carousel"><p>x</p></div>' });
    dev = await startRemoteDev(workspace, target(remote), { liveReload: { debounceMs: 200, codePollingIntervalMs: 100 } });
  });
  after(async () => {
    await dev?.close();
    await remote?.close();
    await workspace?.remove();
  });

  function events() {
    const received = [];
    const req = http.get(`${dev.origin}/_dev/events`, (res) => {
      res.setEncoding('utf8');
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk;
        let i;
        while ((i = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          const type = /^event: (.*)$/m.exec(block)?.[1];
          if (type) received.push({ type, data: JSON.parse(/^data: (.*)$/m.exec(block)[1]) });
        }
      });
      res.on('error', () => {});
    });
    req.on('error', () => {});
    return { received, close: () => req.destroy() };
  }

  async function waitFor(predicate, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (predicate()) return;
      await sleep(25);
    }
    throw new Error('timed out');
  }

  test('pages carry the dev client; a local edit sends one reload; the remote is not polled', async () => {
    const html = await (await dev.get('/articles')).text();
    const client = /<script src="\/_dev\/reload\.js" data-generation="0" data-server="[\w-]+" defer><\/script>\n<\/head>/;
    assert.match(html, client);
    const stream = events();
    try {
      await waitFor(() => stream.received.some((e) => e.type === 'hello'));
      const before = remote.requests.length;
      await workspace.write('styles/styles.css', 'body { color: teal; }\n');
      await waitFor(() => stream.received.some((e) => e.type === 'reload'));
      const reload = stream.received.find((e) => e.type === 'reload');
      assert.deepEqual(reload.data.files, ['styles/styles.css']);
      await sleep(1200);
      assert.equal(stream.received.filter((e) => e.type === 'reload').length, 1);
      assert.equal(remote.requests.length, before, 'no remote request without a page load');
      const after = await (await dev.get('/articles')).text();
      assert.match(after, /Watched/);
      assert.match(after, new RegExp(`data-generation="${reload.data.generation}"`), 'the refetched page carries the new generation');
      assert.equal(reload.data.generation, 1);
      assert.equal(remote.requests.length, before + 1, 'a reload fetches the page again');
    } finally {
      stream.close();
    }
  });

  test('page compatibility problems are embedded for the overlay', async () => {
    const html = await (await dev.get('/carousel')).text();
    const json = /<script type="application\/json" data-foliwake-dev-problems>(.*?)<\/script>/s.exec(html)?.[1];
    assert.ok(json);
    const problems = JSON.parse(json);
    assert.equal(problems[0].code, 'CODE_COMPONENT_NOT_DECLARED');
  });
});
