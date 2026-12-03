// Local server behaviour over HTTP (contract §9).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import net from 'node:net';

import { startDevServer } from '../../dist/server/server.js';
import { EDITOR_FILES, writeEditorFiles } from '../publish/editor-fixture.js';
import { createWorkspace, get, startServer } from './helpers.js';

describe('local server', () => {
  let workspace;
  let app;

  before(async () => {
    workspace = await createWorkspace();
    await writeEditorFiles(workspace.cwd);
    app = await startServer(workspace);
  });

  after(async () => {
    await app.close();
    await workspace.remove();
  });

  test('serves authoring data locally without adding it to pages', async () => {
    for (const [file, bytes] of Object.entries(EDITOR_FILES)) {
      const response = await get(app.origin, `/${file}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
    assert.equal((await get(app.origin, '/outside/palette.json')).status, 404);
    assert.equal((await get(app.origin, '/editor/notes.txt')).status, 404);
    assert.doesNotMatch(await (await get(app.origin, '/')).text(), /editor\//);
  });

  test('binds to loopback only', () => {
    assert.equal(app.address, '127.0.0.1');
  });

  test('renders the home page inside the local shell', async () => {
    const res = await get(app.origin, '/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-type'), /^text\/html; charset=utf-8/);
    const html = await res.text();
    assert.match(html, /^<!doctype html>\n<html lang="en" data-env="local" data-html-contract="2">/);
    assert.match(html, /<title>Welcome<\/title>/);
    assert.match(html, /<link rel="stylesheet" href="\/styles\/styles.css">/);
    assert.match(html, /<script type="module" src="\/scripts\/components.js"><\/script>/);
    assert.match(html, /<main>[\s\S]*<h1>Welcome<\/h1>[\s\S]*<div data-component="hero" class="hero">[\s\S]*<\/main>/);
    assert.ok(html.includes('<img data-field="image" src="/media/images/road.jpg?w=960" srcset="/media/images/road.jpg?w=480 480w, /media/images/road.jpg?w=960 960w" sizes="(max-width: 68rem) 100vw, 68rem" width="960" height="400" alt="A road through the countryside" fetchpriority="high">'), html);
    assert.ok(html.includes('  <link rel="stylesheet" href="/styles/styles.css">\n  <link rel="stylesheet" href="/components/hero/hero.css" data-component-css="hero">\n  <script type="module" src="/scripts/components.js"></script>'), html);
    assert.doesNotMatch(html, /<meta name="description"/);
  });

  test('serves <page path>.plain.html as preview and live do: the body without the shell or the reload script', async () => {
    const res = await get(app.origin, '/index.plain.html');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/html; charset=utf-8/);
    const html = await res.text();
    assert.match(html, /<h1>Welcome<\/h1>/);
    assert.doesNotMatch(html, /<!doctype html>|<main>|data-env="local"/i, 'no shell');
    const help = await (await get(app.origin, '/help.plain.html')).text();
    assert.doesNotMatch(help, /<title>/);
    assert.equal((await get(app.origin, '/missing.plain.html')).status, 404);
  });

  test('links the stylesheets the working descriptor declares for the components a page uses', async () => {
    const original = await workspace.read('components/components.json');
    const links = async (pathname) => [...(await (await get(app.origin, pathname)).text()).matchAll(/data-component-css="([^"]+)"/g)].map((m) => m[1]);
    try {
      assert.deepEqual(await links('/help'), ['accordion', 'hero'], 'sorted by name');
      const descriptor = JSON.parse(original);
      descriptor.components.accordion.css = false;
      delete descriptor.components.hero;
      await workspace.write('components/components.json', JSON.stringify(descriptor));
      assert.deepEqual(await links('/help'), [], 'css: false and undeclared components are not linked');
      await workspace.write('components/components.json', '{ not json');
      assert.deepEqual(await links('/help'), [], 'an unreadable descriptor links nothing');
    } finally {
      await workspace.write('components/components.json', original);
    }
  });

  test('emits an escaped description meta and title', async () => {
    await workspace.replace('content/questions.md', 'title: Questions\n', 'title: "</title><script>x</script>"\ndescription: Q & "A"\n');
    try {
      const html = await (await get(app.origin, '/questions')).text();
      assert.match(html, /<title>&lt;\/title&gt;&lt;script&gt;x&lt;\/script&gt;<\/title>/);
      assert.match(html, /<meta name="description" content="Q &amp; &quot;A&quot;">/);
      assert.doesNotMatch(html, /<script>x<\/script>/);
    } finally {
      await workspace.replace('content/questions.md', 'title: "</title><script>x</script>"\ndescription: Q & "A"\n', 'title: Questions\n');
    }
  });

  test('serves working-directory edits on the next request', async () => {
    await workspace.replace('content/index.md', 'title: Learn at your own pace', 'title: Edited without restarting');
    const html = await (await get(app.origin, '/')).text();
    assert.match(html, /<h2 data-field="title">Edited without restarting<\/h2>/);

    await workspace.write('styles/styles.css', '/* edited */ body { color: rebeccapurple; }\n');
    const css = await get(app.origin, '/styles/styles.css');
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(await css.text(), '/* edited */ body { color: rebeccapurple; }\n');
  });

  test('redirects non-normalized forms of existing paths with 308', async () => {
    const res = await get(app.origin, '/questions/');
    assert.equal(res.status, 308);
    assert.equal(res.headers.get('location'), '/questions');
    assert.equal((await get(app.origin, '/Questions')).status, 308);
  });

  test('returns 404 for unknown pages', async () => {
    const res = await get(app.origin, '/nope');
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  test('serves code with the contract MIME types', async () => {
    const js = await get(app.origin, '/scripts/components.js');
    assert.equal(js.status, 200);
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
    const json = await get(app.origin, '/components/components.json');
    assert.equal(json.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal((await json.json()).htmlContract, 2);
  });

  test('serves generated image variants, never the original file', async () => {
    const res = await get(app.origin, '/media/images/road.jpg?w=480');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
    const { default: sharp } = await import('sharp');
    assert.equal((await sharp(bytes).metadata()).width, 480);
    const original = await readFile(workspace.file('content/images/road.jpg'));
    assert.ok(!bytes.equals(original));

    for (const pathname of ['/media/images/road.jpg', '/media/images/road.jpg?w=123', '/media/images/road.jpg?w=abc', '/media/images/road.jpg?w=1600']) {
      assert.equal((await get(app.origin, pathname)).status, 404, pathname);
    }
  });

  test('refuses traversal, encoded separators, dotfiles and other file types', async () => {
    await workspace.write('scripts/.secret.js', 'secret');
    await workspace.write('scripts/notes.txt', 'text');
    const paths = [
      '/media/../package.json',
      '/media/%2e%2e/%2e%2e/etc/passwd',
      '/media/images%2froad.jpg',
      '/scripts/..%5c..%5cpackage.json',
      '/scripts/%00.js',
      '/scripts/.secret.js',
      '/scripts/notes.txt',
      '/content/index.md',
      '/package.json',
      '/media/index.md',
      '/components/',
    ];
    for (const pathname of paths) {
      // fetch normalizes literal dot segments, so send the raw request line.
      const status = await rawStatus(app.origin, pathname);
      assert.equal(status, 404, pathname);
    }
  });

  test('fonts and images under the code directories are served with their types; an SVG is sandboxed', async () => {
    const { mkdir, writeFile: write } = await import('node:fs/promises');
    await mkdir(workspace.file('styles/fonts'), { recursive: true });
    await write(workspace.file('styles/fonts/site.woff2'), Buffer.from('wOF2fake'));
    await write(workspace.file('styles/fonts/site.ttf'), Buffer.from('ttf-fake'));
    await workspace.write('components/hero/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await write(workspace.file('components/hero/bg.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const expected = { '/styles/fonts/site.woff2': 'font/woff2', '/styles/fonts/site.ttf': 'font/ttf', '/components/hero/icon.svg': 'image/svg+xml', '/components/hero/bg.png': 'image/png' };
    for (const [pathname, type] of Object.entries(expected)) {
      const res = await get(app.origin, pathname);
      assert.equal(res.status, 200, pathname);
      assert.equal(res.headers.get('content-type'), type, pathname);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', pathname);
    }
    const svg = await get(app.origin, '/components/hero/icon.svg');
    assert.equal(svg.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
    assert.equal((await get(app.origin, '/styles/fonts/site.woff2')).headers.get('content-security-policy'), null);
  });

  test('HEAD returns headers without a body; other methods are refused', async () => {
    const head = await get(app.origin, '/', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const post = await get(app.origin, '/', { method: 'POST' });
    assert.equal(post.status, 405);
  });

  test('fails instead of choosing another port when the port is busy', async () => {
    const { port } = app.server.address();
    await assert.rejects(startDevServer({ cwd: workspace.cwd, port, log() {} }), { code: 'EADDRINUSE' });
  });
});

function rawStatus(origin, pathname) {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => {
      socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => resolve(Number(data.split(' ')[1])));
    socket.on('error', reject);
  });
}
