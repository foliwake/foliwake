// Pictures of the media catalog in `foliwake dev` (src/server/dev-assets.ts, docs/contracts/media-catalog.md §6.2): the
// page is laid out before a byte is fetched, the original is fetched once and never answered itself, a picture that
// cannot be had is a placeholder, and a kept site (`--watch`) sees a changed item within its time.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, mock, test } from 'node:test';

import sharp from 'sharp';

import { LocalAssets, OriginalUnavailable } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { devFiles } from '../../dist/server/dev-files.js';
import { createDevSite } from '../../dist/server/dev-site.js';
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

/** Who answers about one item, `state.now`; `state.fails`: its failure of originals, `state.names` of names. */
const linkTo = (state) => async () => {
  if (state.unasked) return UNASKED;
  return { kind: 'server', server: serverOf(state) };
};
const UNASKED = { kind: 'unasked', why: 'This folder is not linked to a site.', fix: 'Link it.' };
const serverOf = (state) => ({
  title: 'https://cms.test',
  signIn: state.signIn ?? '',
  firstRequest: (names) => names,
  async resolve(names) {
    state.asked = (state.asked ?? 0) + 1;
    await state.during?.();
    if (state.names) throw state.names;
    const item = state.now?.facts ?? null;
    return { names: names.map((name) => ({ name, item, near: [] })), maxBytes: 1_000_000 };
  },
  async original({ n }) {
    state.reads.push(n);
    await state.held;
    if (state.fails) throw state.fails;
    return state.sends ?? state.now.bytes;
  },
});

async function start(assetSource, options = {}) {
  server = createDevServer({ cwd, assetSource, log: () => {}, ...options });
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
  'the server sends nothing': { fails: new Error('no route to host') },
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
  const get = await start(async () => UNASKED);
  const src = srcOf(await (await get('/a')).text());
  assert.match(await (await get(src)).text(), /<svg.*asset:signs\/arm/);
  const diagnostics = await (await get('/_dev/diagnostics')).text();
  assert.match(diagnostics, /1 diagnostic\(s\), 0 error\(s\)/);
  assert.match(diagnostics, /CONTENT_ASSET_UNCHECKED/);
});

for (const keepSite of [true, false]) {
  test(
    `the plain body of a page in error: one build and one question, ${keepSite ? 'kept' : 'not kept'}`,
    T,
    async () => {
      const state = { now: null, reads: [], during: () => state.asked > 1 && (state.names = new Error('timed out')) };
      const get = await start(linkTo(state), { keepSite });
      const response = await get('/a.plain.html');
      assert.equal(response.status, 500);
      assert.match(await response.text(), /CONTENT_ASSET_UNKNOWN/);
      assert.equal(state.asked, 1);
    },
  );
}

test('the text of a placeholder is only text', T, async () => {
  const get = await start(async () => UNASKED);
  const response = await get(`/_dev/asset-placeholder.svg?name=${encodeURIComponent('<script>alert(1)</script>')}`);
  assert.doesNotMatch(await response.text(), /<script/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
});

for (const keepSite of [true, false]) {
  const when = keepSite ? 'after 30 seconds, the site kept' : 'at once, every request a build';
  test(`a replaced picture shows ${when}`, T, async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
    const first = await versionOf(1, await picture(40, 30, { r: 0, g: 0, b: 9 }));
    const state = { now: first, reads: [] };
    const get = await start(linkTo(state), { keepSite });
    const shown = async () => srcOf(await (await get('/a')).text());
    const before = await shown();
    state.now = await versionOf(2, await picture(41, 30, { r: 0, g: 0, b: 9 }));
    assert.equal((await shown()) === before, keepSite);
    mock.timers.tick(31_000);
    assert.ok((await shown()).includes(state.now.facts.version.sha256));
  });
}

test('two requests for sizes of one picture fetch it once', T, async () => {
  const state = { now: await versionOf(1, await picture(901, 31, { r: 9, g: 9, b: 0 })), reads: [] };
  let release;
  state.held = new Promise((resolve) => (release = resolve));
  const get = await start(linkTo(state));
  const src = srcOf(await (await get('/a')).text());
  const both = [get(src), get(src.replace('w=901', 'w=480'))];
  while (state.reads.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 50)); // time for the second one to ask, if it would
  release();
  assert.deepEqual(
    (await Promise.all(both)).map(({ status }) => status),
    [200, 200],
  );
  assert.deepEqual(state.reads, [1]);
});

/**
 * What is answered now, after a time in which the item was told and its picture was fetched. Then: the codes of `page
 * check`, what the next page shows, and what a request for the picture's address gets.
 */
const ANSWERS = {
  yes: [{}, [], 'picture', 200],
  'the name is unknown': [{ now: null }, ['CONTENT_ASSET_UNKNOWN'], 'error', 404],
  'the server refuses': [{ names: new Error('ROLE_FORBIDS') }, ['CONTENT_ASSET_UNCHECKED'], 'placeholder', 404],
  'no answer': [{ names: new Error('timed out') }, ['CONTENT_ASSET_UNCHECKED'], 'placeholder', 404],
  'signed out since': [{ unasked: true }, ['CONTENT_ASSET_UNCHECKED'], 'placeholder', 404],
};
for (const [index, [name, [answer, codes, shows, status]]] of Object.entries(ANSWERS).entries()) {
  test(`${name}: page check, the page and the picture of a running server agree`, T, async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
    const state = { now: await versionOf(1, await picture(50 + index, 30, { r: 9, g: 0, b: 9 })), reads: [] };
    const get = await start(linkTo(state), { keepSite: index % 2 === 0 });
    const src = srcOf(await (await get('/a')).text());
    assert.equal((await get(src)).status, 200);

    Object.assign(state, answer);
    mock.timers.tick(31_000);
    assert.equal((await get(src)).status, status, 'before a page is loaded');
    const contentRoot = path.join(cwd, 'content');
    const checked = await buildSite({ cwd, contentRoot, assets: new LocalAssets({ source: linkTo(state) }) });
    assert.deepEqual(
      checked.diagnostics.map(({ code }) => code),
      codes,
    );
    const response = await get('/a');
    const html = await response.text();
    const shown = response.status === 500 ? 'error' : srcOf(html) === src ? 'picture' : 'placeholder';
    assert.equal(shown, shows);
    assert.equal((await get(src)).status, status);
  });
}

const READS = {
  'the file of a picture is lost': [new OriginalUnavailable('missing'), 200],
  'the storage did not answer for it': [new OriginalUnavailable('unread'), 200],
  'its answer was cut off': [new OriginalUnavailable('cut'), 200],
  'the site is unknown': [new Error('it answered 404 for a picture'), 404],
  'no answer': [new Error('timed out'), 404],
};
for (const [index, [name, [fails, next]]] of Object.entries(READS).entries()) {
  const after = next === 404 ? 'no picture is shown until a page asks again' : 'it is asked for again';
  test(`${name} while a picture is read: a placeholder; ${after}`, T, async () => {
    const now = await versionOf(1, await picture(70 + index, 30, { r: 9, g: 0, b: 9 }));
    const state = { now, reads: [], fails };
    const get = await start(linkTo(state), { keepSite: true });
    const src = srcOf(await (await get('/a')).text());
    assert.equal((await get(src)).headers.get('content-type'), 'image/svg+xml');
    state.fails = undefined;
    assert.equal((await get(src)).status, next);
    assert.equal(srcOf(await (await get('/a')).text()), src);
    assert.equal((await get(src)).status, 200);
  });
}

const contentFile = (name) => path.join(cwd, 'content', name);
const settled = () => new Promise((resolve) => setTimeout(resolve, 80)); // past the time a change needs to settle
const asked = (name) => page('a', `![](asset:${name})`);

/** How the only page that shows a picture loses it; what is asked after that, when the answer was old by then. */
const REMOVED = {
  'the page names it no more': () => writeFile(contentFile('a.md'), page('a', 'No picture.')),
  'the page is removed': () => rm(contentFile('a.md')),
  'the content folder is gone': () => rename(path.join(cwd, 'content'), path.join(cwd, 'moved')),
};
for (const keepSite of [true, false]) {
  for (const [index, [name, remove]] of Object.entries(REMOVED).entries()) {
    test(`${name}, ${keepSite ? 'the site kept' : 'every request a build'}: not shown, not asked for`, T, async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
      const state = { now: await versionOf(1, await picture(90 + index, 30, { r: 9, g: 0, b: 9 })), reads: [] };
      const get = await start(linkTo(state), { keepSite });
      const src = srcOf(await (await get('/a')).text());
      assert.equal((await get(src)).status, 200);
      const before = state.asked;
      try {
        await remove();
        mock.timers.tick(31_000);
        await get('/a');
        assert.equal((await get(src)).status, 404);
        assert.equal(state.asked, before);
      } finally {
        await rename(path.join(cwd, 'moved'), path.join(cwd, 'content')).catch(() => undefined);
        await writeFile(contentFile('a.md'), asked('signs/arm'));
        await settled();
      }
    });
  }
}

test(
  'a name removed while the server is asked: the page is of one reading, and the next one has no picture',
  T,
  async () => {
    const state = { now: await versionOf(1, await picture(95, 30, { r: 9, g: 0, b: 9 })), reads: [] };
    state.during = () => writeFile(contentFile('a.md'), page('a', 'No picture.'));
    const get = await start(linkTo(state), { keepSite: true });
    try {
      const src = srcOf(await (await get('/a')).text());
      assert.equal((await get(src)).status, 200, 'the page that shows it is the present one');
      assert.doesNotMatch(await (await get('/a')).text(), /<img/);
      assert.equal((await get(src)).status, 404);
    } finally {
      await writeFile(contentFile('a.md'), asked('signs/arm'));
      await settled();
    }
  },
);

test('a kept site asks once a page load: a failure is its answer, and the next load asks again', T, async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
  const state = { now: await versionOf(1, await picture(96, 30, { r: 9, g: 0, b: 9 })), reads: [] };
  const get = await start(linkTo(state), { keepSite: true });
  const shown = async () => srcOf(await (await get('/a')).text());
  const src = await shown();
  assert.equal(await shown(), src);
  assert.equal(state.asked, 1);
  mock.timers.tick(31_000);
  // Only the first question fails: a second one in the same load would show the picture.
  state.during = () => {
    state.during = undefined;
    throw new Error('timed out');
  };
  assert.match(await shown(), /placeholder/);
  assert.equal(state.asked, 2);
  assert.equal((await get(src)).status, 404);
  assert.equal(state.asked, 2, 'a picture does not ask');
  assert.equal(await shown(), src);
  assert.equal(state.asked, 3);
});

const PICTURE = /src="\/_dev\/assets\/[0-9a-f]{2}\//;
const PLACEHOLDER = /src="\/_dev\/asset-placeholder/;
const TIMED_OUT = { names: new Error('timed out') };
/** A kept site is loaded after 30 seconds: how it was built, what is new, the builds that makes, what the page shows. */
const RENEWALS = {
  'the same answer': [{}, {}, 0, PICTURE],
  'the same answer to another sign-in': [{}, { signIn: 'other' }, 0, PICTURE],
  'another answer': [{}, { isReplaced: true }, 1, PICTURE],
  'no answer': [{}, TIMED_OUT, 1, PLACEHOLDER],
  'no answer again': [TIMED_OUT, {}, 0, PLACEHOLDER],
  'an answer after none': [TIMED_OUT, { names: undefined }, 1, PICTURE],
  'another page': [{}, { edits: true }, 1, PICTURE],
};
for (const [index, [name, [first, then, builds, shows]]] of Object.entries(RENEWALS).entries()) {
  test(`a kept site after 30 seconds, ${name}: one question, ${builds} build(s)`, T, async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
    const colour = { r: 9, g: 9, b: 9 };
    const next = await versionOf(2, await picture(120 + index, 30, colour));
    const state = { now: await versionOf(1, await picture(110 + index, 30, colour)), reads: [], ...first };
    let built = 0;
    const collections = { inputs: async () => [], entities: async () => ((built += 1), null) }; // read once a build
    const files = devFiles({ cwd, contentRoot: path.join(cwd, 'content'), data: null, collections });
    const site = createDevSite({ ...files, assetSource: linkTo(state), log: () => {}, keep: true });
    await site.current();
    assert.deepEqual([built, state.asked], [1, 1]);
    Object.assign(state, then, then.isReplaced ? { now: next } : {});
    if (then.edits) await writeFile(contentFile('b.md'), page('b', 'New.'));
    mock.timers.tick(31_000);
    try {
      const { body } = (await site.current()).site.pages.find(({ id }) => id === 'a');
      assert.deepEqual([built, state.asked], [1 + builds, 2]);
      assert.match(body, shows);
      const isShown = (await site.pictureOf(state.now.facts.version)) !== null;
      assert.equal(isShown, body.includes(state.now.facts.version.sha256));
      if (isShown) await site.current();
      assert.deepEqual([built, state.asked], [1 + builds, 2], 'the time is that of the last question');
    } finally {
      await rm(contentFile('b.md'), { force: true });
    }
  });
}

test('a picture that a page could not show when it was made: the same answer builds the page again', T, async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
  const now = await versionOf(1, await picture(130, 30, { r: 9, g: 9, b: 9 }));
  now.facts.size = null; // its page needs the bytes
  const state = { now, reads: [], fails: new OriginalUnavailable('unread') };
  const get = await start(linkTo(state), { keepSite: true });
  assert.match(await (await get('/a')).text(), PLACEHOLDER);
  state.fails = undefined;
  mock.timers.tick(31_000);
  assert.match(await (await get('/a')).text(), PICTURE);
});

test('the picture of another project of the same user is not shown, linked or not', T, async () => {
  const state = { now: await versionOf(1, await picture(80, 30, { r: 9, g: 0, b: 9 })), reads: [] };
  const src = srcOf(await (await (await start(linkTo(state)))('/a')).text());
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${src}`)).status, 200);
  await new Promise((resolve) => server.close(resolve));
  const other = { now: await versionOf(1, await picture(81, 30, { r: 9, g: 0, b: 9 })), reads: [] };
  for (const link of [async () => UNASKED, linkTo(other)]) {
    const get = await start(link);
    await get('/a');
    assert.equal((await get(src)).status, 404);
    await new Promise((resolve) => server.close(resolve));
  }
  server = null;
});
