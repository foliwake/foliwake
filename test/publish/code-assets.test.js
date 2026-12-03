// Fonts and images in code releases (shared/code-files.ts): captured from the
// commit under components/, scripts/ and styles/, referenced from CSS with the
// same relative-reference rules as scripts, uploaded and served by the origin
// with their content types; an SVG is served sandboxed. Other file types stay
// out of a release as before.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { cleanupAll, commitCode, editFile, git, readJson, setup } from './helpers.js';

import { EDITOR_FILES, writeEditorFiles } from './editor-fixture.js';

after(cleanupAll);

const FONT = Buffer.from('wOF2 not really a font');
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script>alert(1)</script><rect width="1" height="1"/></svg>';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function withAssets(ws, css) {
  await mkdir(path.join(ws, 'styles', 'fonts'), { recursive: true });
  await writeFile(path.join(ws, 'styles', 'fonts', 'site.woff2'), FONT);
  await writeFile(path.join(ws, 'styles', 'fonts', 'site.ttf'), FONT);
  await writeFile(path.join(ws, 'components', 'hero', 'icon.svg'), SVG);
  await writeFile(path.join(ws, 'components', 'hero', 'bg.png'), PNG);
  await writeFile(path.join(ws, 'styles', 'notes.txt'), 'not site code\n');
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n${css}\n`);
}

const FONT_CSS = '@font-face { font-family: Site; src: url("./fonts/site.woff2") format("woff2"), url("./fonts/site.ttf?v=1#iefix") format("truetype"); }';

// node:http, because fetch() does not let us set Host.
function request(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host: `127.0.0.1:${port}` } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('fonts and images are captured, referenced from CSS, released with their types and served by the origin', async () => {
  const { ws, store, publisher } = await setup();
  let server = null;
  try {
    await withAssets(ws, `${FONT_CSS}\n.hero { background: url("../components/hero/bg.png"); }`);
    commitCode(ws, 'fonts and images');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    const cd = prepared.codeRelease;
    const record = await readJson(store, `code-releases/${cd}.json`);
    for (const file of ['styles/fonts/site.woff2', 'styles/fonts/site.ttf', 'components/hero/icon.svg', 'components/hero/bg.png']) {
      assert.ok(record.files[file], `${file} is in the release`);
    }
    assert.equal(record.files['styles/notes.txt'], undefined, 'other file types stay out');
    assert.equal((await store.get(`code/${cd}/styles/fonts/site.woff2`)).contentType, 'font/woff2', 'uploaded with its type');
    assert.equal((await store.get(`code/${cd}/components/hero/icon.svg`)).contentType, 'image/svg+xml');
    assert.ok((await store.get(`code/${cd}/styles/fonts/site.woff2`)).body.equals(FONT), 'bytes unchanged');

    assert.equal((await publisher.promoteCode({ codeRelease: cd, requestedBy: 'test' })).state, 'committed');
    server = await startOrigin({ store, site: 'test', port: 0, log() {} });
    const port = server.address().port;
    const expected = {
      'styles/fonts/site.woff2': 'font/woff2',
      'styles/fonts/site.ttf': 'font/ttf',
      'components/hero/icon.svg': 'image/svg+xml',
      'components/hero/bg.png': 'image/png',
    };
    for (const [file, type] of Object.entries(expected)) {
      const res = await request(port, `/code/${cd}/${file}`);
      assert.equal(res.status, 200, file);
      assert.equal(res.headers['content-type'], type, file);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', file);
      assert.match(res.headers['cache-control'], /immutable/, file);
    }
    const svg = await request(port, `/code/${cd}/components/hero/icon.svg`);
    assert.equal(svg.headers['content-security-policy'], "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox", 'an SVG opened on its own runs no script');
    assert.equal((await request(port, `/code/${cd}/styles/fonts/site.woff2`)).headers['content-security-policy'], undefined);
    assert.equal((await request(port, `/code/${cd}/styles/notes.txt`)).status, 404);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    publisher.close();
  }
});

test('a CSS reference to a font that is not in the release refuses the release, as for scripts', async () => {
  const { ws, publisher } = await setup();
  try {
    await editFile(ws, 'styles/styles.css', (text) => `${text}\n@font-face { font-family: Gone; src: url("./fonts/missing.woff2"); }\n`);
    commitCode(ws, 'missing font');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'failed', JSON.stringify(prepared));
    assert.match(prepared.message, /fonts\/missing\.woff2.*not in the release/);
  } finally {
    publisher.close();
  }
});

test('one list decides capture and watching: fonts and images in, other types and dot paths out', async () => {
  const { isCodeInput } = await import('../../dist/publish/git.js');
  const { isCodeFile } = await import('../../dist/server/code-watcher.js');
  const inside = [
    'editor/palette.json',
    'editor/signs/x/1.png',
    'styles/fonts/a.woff2',
    'styles/fonts/a.woff',
    'styles/fonts/a.ttf',
    'styles/fonts/a.otf',
    'components/x/icon.svg',
    'components/x/bg.png',
    'components/x/a.jpg',
    'components/x/a.jpeg',
    'components/x/a.webp',
    'components/x/a.avif',
    'components/x/a.gif',
    'scripts/a.js',
    'styles/a.css',
    'components/x/x.json',
  ];
  const outside = [
    'outside/palette.json',
    'editor/notes.txt',
    'editor/.private/a.json',
    'styles/notes.txt',
    'styles/a.TTF',
    'components/x/a.mp4',
    'styles/.fonts/a.woff2',
    'styles/fonts/.a.woff2',
    'content/a.png',
    'a.woff2',
  ];
  for (const file of inside) assert.ok(isCodeInput(file) && isCodeFile(file), file);
  for (const file of outside) assert.ok(!isCodeInput(file) && !isCodeFile(file), file);
});

test('editor data is captured, uploaded and publicly served unchanged; other roots stay out', async () => {
  const { ws, store, publisher } = await setup();
  let server;
  try {
    await writeEditorFiles(ws);
    git(ws, 'add', 'editor', 'outside');
    commitCode(ws, 'authoring data');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    const cd = prepared.codeRelease;
    const record = await readJson(store, `code-releases/${cd}.json`);
    assert.equal(record.files['outside/palette.json'], undefined);
    assert.equal(record.files['editor/notes.txt'], undefined);
    assert.equal((await publisher.promoteCode({ codeRelease: cd, requestedBy: 'test' })).state, 'committed');
    server = await startOrigin({ store, site: 'test', port: 0, log() {} });
    for (const [file, bytes] of Object.entries(EDITOR_FILES)) {
      assert.ok(record.files[file], file);
      assert.deepEqual((await store.get(`code/${cd}/${file}`)).body, bytes);
      const response = await request(server.address().port, `/code/${cd}/${file}`);
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, bytes);
      assert.match(response.headers['cache-control'], /public.*immutable/);
      assert.equal(response.headers['x-content-type-options'], 'nosniff');
      assert.equal(response.headers['content-type'], file.endsWith('.json')
        ? 'application/json; charset=utf-8' : 'image/png');
    }
    for (const file of ['outside/palette.json', 'editor/notes.txt']) {
      assert.equal((await request(server.address().port, `/code/${cd}/${file}`)).status, 404);
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    publisher.close();
  }
});
