// Preview hosts and a frontend that declares `embed` without its script (content-components.md §4.9). The plain
// and branch preview hosts refuse such a pair as check, publish and code promotion do, with the same message: it
// names the missing `"js": true`. The plain host also checks the header and footer fragments a page shows.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, dbIn, git, live, makeWorkspace, open } from './helpers.js';

after(cleanupAll);

const EMBED = ['```component', 'name: embed', 'url: https://youtu.be/dQw4w9WgXcQ', 'title: Welcome', '```'].join('\n');
const MISSING_SCRIPT = /"embed" is declared in components\/components\.json without "js": true/;
const SCRIPT_FIX = /Set "js": true for "embed" in components\/components\.json and add components\/embed\/embed\.js/;

const page = (id, pagePath, body, extra = '') =>
  `---\nid: ${id}\npath: ${pagePath}\ntitle: ${id}\n${extra}---\n\n${body}\n`;

/** The diagnostics page escapes quotes: compare its text as a reader sees it. */
const unescape = (html) => html.replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');

function request(port, pathname, host = `127.0.0.1:${port}`) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers: { host } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: unescape(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** The frontend declares `embed` with CSS only: its player script is gone. */
async function dropEmbedScript(ws) {
  const file = path.join(ws, 'components', 'components.json');
  const descriptor = JSON.parse(await readFile(file, 'utf8'));
  descriptor.components.embed = { css: true, js: false };
  await writeFile(file, `${JSON.stringify(descriptor, null, 2)}\n`);
  await rm(path.join(ws, 'components', 'embed', 'embed.js'));
}

/** Pages: /video with an embed, /a under the default header /nav (an embed), /b under a plain header. */
async function writePages(ws) {
  for (const name of await readdir(path.join(ws, 'content'))) {
    await rm(path.join(ws, 'content', name), { recursive: true });
  }
  const content = (file, text) => writeFile(path.join(ws, 'content', file), text);
  await content('index.md', page('home', '/', '# Home', 'header: /plain-nav\n'));
  await content('nav.md', page('nav', '/nav', EMBED, 'fragment: header\n'));
  await content('plain-nav.md', page('plain-nav', '/plain-nav', 'Menu', 'fragment: header\n'));
  await content('video.md', page('video', '/video', `# Video\n\n${EMBED}`, 'header: /plain-nav\n'));
  await content('a.md', page('a', '/a', '# Page A'));
  await content('b.md', page('b', '/b', '# Page B', 'header: /plain-nav\n'));
}

function assertNamesMissingScript(res, title) {
  assert.equal(res.status, 409, res.text);
  assert.match(res.text, title);
  assert.match(res.text, MISSING_SCRIPT);
  assert.match(res.text, SCRIPT_FIX);
}

describe('preview hosts and embed declared without "js": true', () => {
  let ws;
  let publisher;
  let branches;
  let server;
  let port;
  let codeRelease;
  let sourceRevision;

  before(async () => {
    ws = await makeWorkspace();
    await dropEmbedScript(ws);
    await writeFile(path.join(ws, SITE_FILE), 'version: 1\nchrome:\n  header: /nav\n');
    git(ws, 'add', SITE_FILE);
    commitCode(ws, 'embed without its script; chrome');
    await writePages(ws);
    const store = createMemoryStore();
    publisher = await open(ws, store, { site: 'news' });
    assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
    ({ code_release: codeRelease, source_revision: sourceRevision } = (await live(store)).sr);
    const pages = ['home', 'nav', 'plain-nav', 'video', 'a', 'b'];
    const saved = await publisher.preview({ pages, requestedBy: 'test' });
    assert.equal(saved.state, 'done', JSON.stringify(saved));
    branches = await createBranchManager({ store, dbPath: dbIn(ws), defaultBranch: 'main' });
    server = await startOrigin({ store, site: 'news', port: 0, log() {}, channel: 'preview', defaultBranch: 'main' });
    port = server.address().port;
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    await cleanupAll();
  });

  test('plain preview host: a page with an embed is refused and the message names "js": true', async () => {
    assertNamesMissingScript(await request(port, '/video'), /Incompatible preview/);
  });

  test('plain preview host: an embed only in the header a page shows is refused the same way', async () => {
    assertNamesMissingScript(await request(port, '/a'), /Incompatible preview/);
    const other = await request(port, '/b');
    assert.equal(other.status, 200, 'a page under a header without an embed renders');
  });

  test('branch preview host: code without the embed script is refused and the message names "js": true', async () => {
    assert.equal((await branches.bootstrap({ requestedBy: 'test' })).state, 'done');
    const selected = await branches.select({
      branch: 'feature/video',
      codeRelease,
      sourceRevision,
      requestedBy: 'test',
    });
    assert.equal(selected.state, 'done', JSON.stringify(selected));
    const host = `${branchLabel('feature/video')}.localhost:${port}`;
    assertNamesMissingScript(await request(port, '/video', host), /Incompatible branch preview/);
  });
});

test('code promotion: CSS-only embed code is refused while live plays an embed; live is unchanged', async (t) => {
  const ws = await makeWorkspace();
  await writePages(ws);
  const store = createMemoryStore();
  const publisher = await open(ws, store, { site: 'news' });
  t.after(() => publisher.close());
  assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
  const published = await publisher.publish({ pages: ['video'], requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  const before = await live(store);
  await dropEmbedScript(ws);
  commitCode(ws, 'embed without its script');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
  assert.equal(promoted.state, 'failed', JSON.stringify(promoted));
  assert.equal(promoted.code, 'INCOMPATIBLE_HTML_CONTRACT');
  assert.match(promoted.message, /used by live content: embed/);
  assert.match(promoted.message, MISSING_SCRIPT);
  assert.match(promoted.message, SCRIPT_FIX);
  assert.deepEqual((await live(store)).ref, before.ref, 'live is unchanged');
});
