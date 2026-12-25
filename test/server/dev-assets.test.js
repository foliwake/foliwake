// Pictures of the media catalog in `foliwake dev` (src/server/dev-assets.ts, docs/contracts/media-catalog.md §6.2): the
// page is laid out before a byte is fetched, the original is fetched once and never answered itself, a picture that
// cannot be had is a placeholder, and a kept site (`--watch`) sees a changed item within its time.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, mock, test } from 'node:test';

import sharp from 'sharp';

import { createDevServer } from '../../dist/server/server.js';
import { page, picture } from '../catalog/asset-site.js';

const T = { timeout: 60_000 };
const ID = `as_${'1'.repeat(20)}`;

let root;
let cwd;
let cacheBefore;
let server;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-dev-assets-'));
  cacheBefore = process.env.FOLIWAKE_CACHE_DIR;
  process.env.FOLIWAKE_CACHE_DIR = path.join(root, 'cache');
  cwd = path.join(root, 'site');
  await mkdir(path.join(cwd, 'content'), { recursive: true });
  await writeFile(path.join(cwd, 'content/a.md'), page('a', '![](asset:signs/arm)'));
  await new Promise((resolve) => setTimeout(resolve, 80)); // past the time a change needs to settle
});
after(async () => {
  if (cacheBefore === undefined) delete process.env.FOLIWAKE_CACHE_DIR;
  else process.env.FOLIWAKE_CACHE_DIR = cacheBefore;
  await rm(root, { recursive: true, force: true });
});
afterEach(async () => {
  mock.timers.reset();
  if (server) await new Promise((resolve) => server.close(resolve));
  server = null;
});

async function versionOf(n, bytes) {
  const { width, height } = await sharp(bytes).metadata();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const version = { sha256, ext: 'png', kind: 'image', bytes: bytes.length, class: 'private' };
  return { facts: { id: ID, path: 'signs/arm', n, version, alt: 'An arm.', size: { width, height } }, bytes };
}

/** A server that knows one item, `state.now`; `state.fails`: why it sends no originals. */
function linkTo(state) {
  const assets = {
    title: 'https://cms.test',
    memory: null,
    resolve: async (names) => names.map((name) => ({ name, item: state.now.facts, near: [] })),
    async original({ n }) {
      state.reads.push(n);
      if (state.fails) throw new Error(state.fails);
      return state.sends ?? state.now.bytes;
    },
  };
  return { kind: 'server', server: assets };
}

async function start(assetLink, options = {}) {
  server = createDevServer({ cwd, assetLink, log: () => {}, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (at) => fetch(`http://127.0.0.1:${server.address().port}${at}`);
}
const srcOf = (html) => /<img[^>]* src="([^"]+)"/.exec(html)[1].replaceAll('&amp;', '&');

test('a page is laid out without a byte; the picture is fetched once and only variants are answered', T, async () => {
  const state = { now: await versionOf(1, await picture(900, 30, { r: 9, g: 0, b: 0 })), reads: [] };
  const get = await start(linkTo(state));
  const html = await (await get('/a')).text();
  assert.match(html, /width="900" height="30" alt="An arm\."/);
  assert.match(html, /480w.*900w/);
  assert.deepEqual(state.reads, []);
  const src = srcOf(html);
  for (const _ of [1, 2]) {
    const response = await get(src);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).width, 900);
  }
  assert.deepEqual(state.reads, [1]);
  assert.equal((await get(src.split('?')[0])).status, 404, 'the original has no address');
  assert.equal((await get(src.replace('w=900', 'w=901'))).status, 404);
});

const LOST = {
  'the server sends nothing': { fails: 'no route to host' },
  'the server sends other bytes': { sends: Buffer.from('other') },
};
for (const [index, [name, lost]] of Object.entries(LOST).entries()) {
  test(`${name}: a placeholder with the name`, T, async () => {
    const state = { now: await versionOf(1, await picture(20 + index, 30, { r: 0, g: 9, b: 0 })), reads: [], ...lost };
    const get = await start(linkTo(state));
    const response = await get(srcOf(await (await get('/a')).text()));
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.match(await response.text(), /asset:signs\/arm/);
  });
}

test('a folder that is not linked shows a placeholder and one warning', T, async () => {
  const get = await start({ kind: 'unasked', why: 'This folder is not linked to a site.', fix: 'Link it.' });
  const src = srcOf(await (await get('/a')).text());
  assert.match(await (await get(src)).text(), /<svg.*asset:signs\/arm/);
  const diagnostics = await (await get('/_dev/diagnostics')).text();
  assert.match(diagnostics, /1 diagnostic\(s\), 0 error\(s\)/);
  assert.match(diagnostics, /CONTENT_ASSET_UNCHECKED/);
});

test('the text of a placeholder is only text', T, async () => {
  const get = await start({ kind: 'unasked', why: 'x', fix: 'y' });
  const response = await get(`/_dev/asset-placeholder.svg?name=${encodeURIComponent('<script>alert(1)</script>')}`);
  assert.doesNotMatch(await response.text(), /<script/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
});

for (const keepSite of [true, false]) {
  test(
    `a replaced picture shows after 30 seconds, ${keepSite ? 'the site kept' : 'every request a build'}`,
    T,
    async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
      const first = await versionOf(1, await picture(40, 30, { r: 0, g: 0, b: 9 }));
      const state = { now: first, reads: [] };
      const get = await start(linkTo(state), { keepSite });
      const shown = async () => srcOf(await (await get('/a')).text());
      const before = await shown();
      state.now = await versionOf(2, await picture(41, 30, { r: 0, g: 0, b: 9 }));
      assert.equal(await shown(), before, 'the answers are not old yet');
      mock.timers.tick(31_000);
      const now = await shown();
      assert.notEqual(now, before);
      assert.ok(now.includes(state.now.facts.version.sha256));
    },
  );
}
