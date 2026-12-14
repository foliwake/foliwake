// The strict live policy and embedded players (content-components.md §4.9; file-layer-v1.md §14 "E": "a page
// with an embed publishes under the strict CSP"). The entry of a page with an `embed` records the player origins
// of its services (`metadata.embed_origins`); its live policy allows frames from those origins and the host only.
// Pages without one keep the policy (and the entry) they had. Origins off the list never reach a policy.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { livePageCsp } from '@foliwake/release-formats/page-csp';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { createMemoryStore } from '../../dist/store/memory.js';
import { entryDigest } from '../../dist/publish/records.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open } from './helpers.js';

after(cleanupAll);

const YT = 'https://www.youtube-nocookie.com';
const VIMEO = 'https://player.vimeo.com';
const STRICT = 'version: 1\ndelivery:\n  csp: strict\n';
const VIDEO_PAGE = [
  '---',
  'id: video',
  'path: /video',
  'title: Video',
  '---',
  '# Video',
  '',
  '```component',
  'name: embed',
  'url: https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  'title: How to water a bed',
  '```',
  '',
  '```component',
  'name: embed',
  'url: https://vimeo.com/76979871',
  'title: The same, on Vimeo',
  '```',
  '',
].join('\n');

function request(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

// The entry digest of the home page published from these inputs by the engine before embeds (origin/main
// 6cbc988e, computed 2026-12-14): an entry without an embed must stay byte for byte the same.
const HOME_DIGEST_BEFORE_EMBED = 'sha256:eeb1975c7f977891158fec50a837296c32c27daadded0d495a1eaf19e6c64c3d';

const frameSrc = (policy) => policy.split('; ').filter((part) => part.startsWith('frame-src'));

test('livePageCsp: frame-src only with listed player origins, sorted and once; nothing else changes', () => {
  const base = livePageCsp('/code/cd_1/');
  assert.equal(frameSrc(base).length, 0, 'no frame-src without players: default-src self applies as before');
  const both = livePageCsp('/code/cd_1/', [], [YT, VIMEO, YT]);
  assert.deepEqual(frameSrc(both), [`frame-src 'self' ${VIMEO} ${YT}`]);
  assert.equal(both.replace(`; frame-src 'self' ${VIMEO} ${YT}`, ''), base, 'the rest of the policy is unchanged');
  const offList = ['https://evil.example', '*', "'unsafe-inline'", 'https://www.youtube.com'];
  const tampered = livePageCsp('/code/cd_1/', [], offList);
  assert.equal(tampered, base, 'origins off the list are ignored, never added');
});

test('a page with embeds publishes under the strict CSP with its players; other pages keep their policy', async (t) => {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, SITE_FILE), STRICT);
  git(ws, 'add', SITE_FILE);
  commitCode(ws, 'strict policy');
  await writeFile(path.join(ws, 'content', 'video.md'), VIDEO_PAGE);
  const store = createMemoryStore();
  const publisher = await open(ws, store, { site: 'news' });
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  await publisher.publish({ pages: ['home', 'video'] });
  const { sr, cr } = await live(store);
  assert.deepEqual(cr.entries['/video'].metadata.embed_origins, [VIMEO, YT]);
  assert.equal(Object.hasOwn(cr.entries['/'].metadata, 'embed_origins'), false);
  assert.equal(
    entryDigest(cr.entries['/'], cr.html_contract),
    HOME_DIGEST_BEFORE_EMBED,
    'other entries keep their digests',
  );

  const server = await startOrigin({ store, site: 'news', port: 0, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const codeBase = `/code/${sr.code_release}/`;

  const video = await request(port, '/video');
  assert.equal(video.status, 200);
  assert.equal(video.headers['content-security-policy'], livePageCsp(codeBase, [], [YT, VIMEO]));
  assert.deepEqual(frameSrc(video.headers['content-security-policy']), [`frame-src 'self' ${VIMEO} ${YT}`]);
  const html = video.body.toString('utf8');
  assert.equal((html.match(/data-component="embed"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /<iframe/, 'no player before the reader asks for it');
  assert.match(html, /data-component-css="embed"|components\/embed\/embed\.css/, 'the shell links the embed styles');

  const home = await request(port, '/');
  assert.equal(home.headers['content-security-policy'], livePageCsp(codeBase));
  assert.equal(frameSrc(home.headers['content-security-policy']).length, 0);
});

test('chrome fragments: an embed in a fragment alone allows its player; values off the list do not', async () => {
  const { pageCspHeader } = await import('../../packages/origin/dist/live-delivery.js');
  const strict = { assetPrefix: '', csp: 'strict', canonicalUrl: null };
  const page = { metadata: { components: [] } };
  const header = { metadata: { components: ['embed'], embed_origins: [YT] } };
  const policy = pageCspHeader(strict, '/code/cd_1/', [page, header])['Content-Security-Policy'];
  assert.deepEqual(frameSrc(policy), [`frame-src 'self' ${YT}`], 'only the provider used: Vimeo stays blocked');
  const tampered = { metadata: { components: ['embed'], embed_origins: ['https://evil.example', YT, 7] } };
  const filtered = pageCspHeader(strict, '/code/cd_1/', [tampered])['Content-Security-Policy'];
  assert.deepEqual(frameSrc(filtered), [`frame-src 'self' ${YT}`]);
  const off = { assetPrefix: '', csp: 'off', canonicalUrl: null };
  assert.deepEqual(pageCspHeader(off, '/code/cd_1/', [header]), {}, 'no policy without csp: strict');
});

const fragmentPage = (id, pagePath, body, extra = '') =>
  `---\nid: ${id}\npath: ${pagePath}\ntitle: ${id}\n${extra}---\n\n${body}\n`;
const HEADER_EMBED = ['```component', 'name: embed', 'url: https://youtu.be/dQw4w9WgXcQ', 'title: Welcome', '```'];

/** A strict site whose default header (/nav) has the only embed; page /b names a header without one. */
async function chromeSite(t) {
  const ws = await makeWorkspace();
  for (const name of await readdir(path.join(ws, 'content')))
    await rm(path.join(ws, 'content', name), { recursive: true });
  await writeFile(path.join(ws, SITE_FILE), `${STRICT}chrome:\n  header: /nav\n`);
  git(ws, 'add', SITE_FILE);
  commitCode(ws, 'strict policy and chrome');
  const content = (file, text) => writeFile(path.join(ws, 'content', file), text);
  await content('nav.md', fragmentPage('nav', '/nav', HEADER_EMBED.join('\n'), 'fragment: header\n'));
  await content('plain-nav.md', fragmentPage('plain-nav', '/plain-nav', 'Menu', 'fragment: header\n'));
  await content('a.md', fragmentPage('a', '/a', '# Page A'));
  await content('b.md', fragmentPage('b', '/b', '# Page B', 'header: /plain-nav\n'));
  const store = createMemoryStore();
  const publisher = await open(ws, store, { site: 'news' });
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  await publisher.publish({ pages: ['nav', 'plain-nav', 'a', 'b'] });
  const server = await startOrigin({ store, site: 'news', port: 0, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('published chrome: a header with the only embed allows its player on the pages that show it', async (t) => {
  const port = await chromeSite(t);
  const shown = await request(port, '/a');
  assert.equal(shown.status, 200);
  assert.match(shown.body.toString('utf8'), /data-component="embed"/, 'the header with the embed is on the page');
  assert.deepEqual(frameSrc(shown.headers['content-security-policy']), [`frame-src 'self' ${YT}`]);
  const other = await request(port, '/b');
  assert.equal(other.status, 200);
  assert.doesNotMatch(other.body.toString('utf8'), /data-component="embed"/);
  assert.equal(frameSrc(other.headers['content-security-policy']).length, 0, 'a page with another header');
});
