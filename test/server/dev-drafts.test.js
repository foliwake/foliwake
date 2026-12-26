// Drafts of pictures in `foliwake dev` (docs/contracts/media-catalog.md §6.3): the page shows the author's file at once,
// whatever becomes of the server; its addresses are of its content; a change of the folder is seen by the kept site and
// by an open page; and the list of drafts stands in the dev pages alone.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rename, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';

import sharp from 'sharp';

import { createDevServer, startDevServer } from '../../dist/server/server.js';
import { DRAFTS, draft, itemOf, linkTo, png, sha256, writePage } from '../catalog/draft-site.js';

const T = { timeout: 60_000 };

let root;
let cwd;
let cacheBefore;
let server;
let made = 0;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-dev-drafts-'));
  cacheBefore = process.env.FOLIWAKE_CACHE_DIR;
  process.env.FOLIWAKE_CACHE_DIR = path.join(root, 'cache');
});
after(async () => {
  if (cacheBefore === undefined) delete process.env.FOLIWAKE_CACHE_DIR;
  else process.env.FOLIWAKE_CACHE_DIR = cacheBefore;
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  cwd = path.join(root, `${(made += 1)}`);
  await mkdir(path.join(cwd, 'content'), { recursive: true });
  await writePage(cwd, 'a', '![An arm](asset:signs/arm)');
});
afterEach(async () => {
  mock.timers.reset();
  if (server) await new Promise((resolve) => server.close(resolve));
  server = null;
});

const getFrom = (at) => fetch(`http://127.0.0.1:${server.address().port}${at}`);
async function start(state, options = {}) {
  server = createDevServer({ cwd, assetSource: linkTo(state), log: () => {}, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}
const pageOf = async (at = '/a') => (await getFrom(at)).text();
const srcOf = (html) => /<img[^>]* src="([^"]+)"/.exec(html)?.[1].replaceAll('&amp;', '&') ?? null;
const addressesOf = (html) => [...new Set(html.match(/\/_dev\/drafts\/[^" ,]+/g) ?? [])];
const settled = () => new Promise((resolve) => setTimeout(resolve, 80)); // past the time a change needs to settle

const OFFLINE = {
  'no link': { unasked: true },
  'a timeout': { refuses: new Error('timed out') },
  'access refused': { refuses: new Error('ROLE_FORBIDS') },
};
for (const keepSite of [true, false]) {
  for (const [name, lost] of Object.entries(OFFLINE)) {
    const how = keepSite ? 'the site kept' : 'every request a build';
    test(
      `${name}, then access again, ${how}: the draft shows all along, the catalog's picture only then`,
      T,
      async () => {
        mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
        const [mine, theirs] = [await png(700, 5), await png(50, 6)];
        await draft(cwd, 'signs/arm.png', mine);
        await writePage(cwd, 'b', '![A leg](asset:signs/leg)');
        const state = { ...lost, items: { 'signs/leg': itemOf([theirs], { at: 'signs/leg', width: 50 }) } };
        await start(state, { keepSite });
        const src = srcOf(await pageOf());
        assert.ok(src.includes(sha256(mine)));
        assert.equal((await getFrom(src)).status, 200);
        assert.match(srcOf(await pageOf('/b')), /placeholder/);

        Object.assign(state, { unasked: false, refuses: undefined });
        const leg = srcOf(await pageOf('/b'));
        assert.equal((await getFrom(leg)).status, 200);

        Object.assign(state, lost);
        mock.timers.tick(31_000);
        assert.equal((await getFrom(leg)).status, 404, 'a picture of the catalog needs an answer');
        assert.equal((await getFrom(src)).status, 200, 'a draft needs none');
        assert.equal(srcOf(await pageOf()), src);
      },
    );
  }
}

for (const keepSite of [true, false]) {
  test(`other bytes change every address, ${keepSite ? 'the site kept' : 'every request a build'}`, T, async () => {
    await draft(cwd, 'signs/arm.png', await png(1000, 1));
    await start({}, { keepSite });
    const html = await pageOf();
    const before = addressesOf(html);
    assert.deepEqual(
      before.map((at) => at.split('?')[1]),
      ['w=1000', 'w=480', 'w=960'],
    );
    for (const at of before) {
      const { width } = await sharp(Buffer.from(await (await getFrom(at)).arrayBuffer())).metadata();
      assert.equal(`w=${width}`, at.split('?')[1]);
    }
    assert.equal((await getFrom(before[0].split('?')[0])).status, 404, 'the file itself has no address');
    assert.equal((await getFrom(before[0].replace('w=1000', 'w=1001'))).status, 404);

    await draft(cwd, 'signs/arm.png', await png(1000, 2));
    assert.equal((await getFrom(before[0])).status, 404, 'an old address never has new bytes');
    const now = addressesOf(await pageOf());
    assert.equal(now.length, 3);
    assert.ok(now.every((at) => !before.includes(at)));
    assert.equal((await getFrom(now[0])).status, 200);
    assert.equal((await getFrom(before[0])).status, 404);
  });
}

/** What happens to the folder of a kept site, and what the next page shows. */
const CHANGES = {
  'the folder is made with a draft': [null, (file) => draft(cwd, file, second), 'second'],
  'a draft is replaced': ['signs/arm.png', (file) => draft(cwd, file, second), 'second'],
  'a file is renamed to the draft': ['signs/other.png', (file) => moved('signs/other.png', file), 'first'],
  'the draft is renamed away': ['signs/arm.png', (file) => moved(file, 'signs/other.png'), null],
  'the draft is removed': ['signs/arm.png', (file) => rm(path.join(cwd, DRAFTS, file)), null],
  'its folder is removed': ['signs/arm.png', () => rm(path.join(cwd, DRAFTS), { recursive: true }), null],
  'a second extension comes': ['signs/arm.png', () => draft(cwd, 'signs/arm.jpg', second), null],
};
const moved = (from, to) => rename(path.join(cwd, DRAFTS, from), path.join(cwd, DRAFTS, to));
let first;
let second;
before(async () => ([first, second] = [await png(60, 1), await png(60, 2)]));

/** Waits until `read` gives `wanted`. */
async function until(read, wanted, what) {
  const end = Date.now() + 15_000;
  for (;;) {
    const found = await read();
    if (found === wanted) return;
    assert.ok(Date.now() < end, `${what}: ${found}, not ${wanted}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

for (const [name, [has, change, shows]] of Object.entries(CHANGES)) {
  test(`${name}: the next page shows it, and an open page is reloaded`, T, async () => {
    if (has) await draft(cwd, has, first);
    await settled();
    const lines = [];
    const liveReload = { debounceMs: 50, polling: true };
    const watching = { port: 0, watch: true, rescanIntervalMs: 100, liveReload };
    const options = {
      contentRoot: path.join(cwd, 'content'),
      assetSource: linkTo({}),
      log: (line) => lines.push(line),
    };
    server = await startDevServer({ cwd, ...options, ...watching });
    await pageOf();
    const events = [];
    server.reload.onReload((event) => events.push(event));

    await change('signs/arm.png');
    const src = srcOf(await pageOf());
    const wanted = { first, second }[shows];
    assert.equal(src?.includes(sha256(wanted ?? Buffer.alloc(0))) ?? null, wanted ? true : null);
    await until(() => events.length > 0, true, 'reloads');
    assert.ok(events[0].files.every((file) => file.startsWith(`${DRAFTS}/signs`)));
  });
}

test('a burst of drafts is one reload', T, async () => {
  await settled();
  const watching = { port: 0, watch: true, rescanIntervalMs: 100, liveReload: { debounceMs: 400, polling: true } };
  const options = { contentRoot: path.join(cwd, 'content'), assetSource: linkTo({}), log: () => {} };
  server = await startDevServer({ cwd, ...options, ...watching });
  const events = [];
  server.reload.onReload((event) => events.push(event));
  for (let n = 0; n < 8; n += 1) await draft(cwd, `signs/p${n}.png`, first);
  await until(() => events.length > 0, true, 'reloads');
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(events.length, 1);
  assert.equal(events[0].files.length, 8);
});

test('another link is another server: the draft is compared again at once', T, async () => {
  await draft(cwd, 'signs/arm.png', first);
  const state = { items: { 'signs/arm': itemOf([second, first]) } };
  await start(state, { keepSite: true });
  const bodies = async () => /data-draft-state="(\w+)"/.exec(await pageOf())?.[1] ?? null;
  assert.equal(await bodies(), null);
  Object.assign(state, { items: {}, signIn: 'another site' });
  assert.equal(await bodies(), 'new');
});

/** What the folder is linked to after a page was loaded; what the address of its picture then answers. */
const RELINKS = {
  'the same link': [() => ({}), 200],
  'another site without the picture': [() => ({ signIn: 'b', items: {} }), 404],
  'another site that refuses': [() => ({ signIn: 'b', refuses: new Error('ROLE_FORBIDS') }), 404],
  'another site with the same picture': [() => ({ signIn: 'b' }), 200],
  'no link': [() => ({ unasked: true }), 404],
};
for (const keepSite of [true, false]) {
  for (const [name, [change, status]] of Object.entries(RELINKS)) {
    const how = keepSite ? 'the site kept' : 'every request a build';
    test(`${name}, ${how}: a picture that is on this computer answers ${status} before a page load`, T, async () => {
      const state = { items: { 'signs/arm': itemOf([first], { width: 60 }) }, signIn: 'a' };
      await start(state, { keepSite });
      const src = srcOf(await pageOf());
      assert.equal((await getFrom(src)).status, 200);
      Object.assign(state, change());
      assert.equal((await getFrom(src)).status, status);
    });
  }
}

test('pictures of the same bytes are files of their own: a changed draft takes no other with it', T, async () => {
  for (const name of ['arm', 'leg']) await draft(cwd, `signs/${name}.png`, first);
  const names = ['arm', 'leg', 'same'].map((name) => `![x](asset:signs/${name})`);
  await writePage(cwd, 'b', names.join('\n\n'));
  await start({ items: { 'signs/same': itemOf([first], { at: 'signs/same', width: 60 }) } }, { keepSite: true });
  const html = await pageOf('/b');
  const shown = [...html.matchAll(/<img[^>]* src="([^"]+)"/g)].map(([, src]) => src);
  assert.equal(new Set(shown).size, 3);
  const statuses = () => Promise.all(shown.map(async (src) => (await getFrom(src)).status));
  assert.deepEqual(await statuses(), [200, 200, 200]);
  await draft(cwd, 'signs/leg.png', second);
  assert.deepEqual(await statuses(), [200, 404, 200]);
});

test('with the rescans of the pages turned off an open page is still reloaded for a draft', T, async () => {
  await settled();
  const watching = { port: 0, watch: true, rescanIntervalMs: 0, liveReload: { debounceMs: 50, polling: true } };
  const options = { contentRoot: path.join(cwd, 'content'), assetSource: linkTo({}), log: () => {} };
  server = await startDevServer({ cwd, ...options, ...watching });
  const events = [];
  server.reload.onReload((event) => events.push(event));
  await draft(cwd, 'signs/arm.png', first);
  await until(() => events.length > 0, true, 'reloads');
  assert.deepEqual(events[0].files, [`${DRAFTS}/signs/arm.png`]);
});

test('a kept site sees a drafts folder that becomes a link to nothing', T, async () => {
  await draft(cwd, '../state', '');
  await start({ items: { 'signs/arm': itemOf([first]) } }, { keepSite: true });
  assert.equal((await getFrom('/a')).status, 200);
  await symlink('nowhere', path.join(cwd, DRAFTS));
  assert.match(await pageOf(), /CONTENT_ASSET_DRAFT/);
});

test('the list tells each draft with its state, its file and its pages', T, async () => {
  const lines = [];
  await draft(cwd, 'signs/arm.png', first);
  await draft(cwd, 'signs/leg.png', first);
  await draft(cwd, 'signs/hand.png', first);
  await draft(cwd, 'signs/foot.png', Buffer.from('<script>'));
  await draft(cwd, 'signs/same.png', second);
  await draft(cwd, 'signs/unused.png', first);
  const names = ['leg', 'hand', 'same'].map((name) => `![x](asset:signs/${name})`);
  await writePage(cwd, 'b', ['![x](asset:signs/arm)', ...names].join('\n\n'));
  await writePage(cwd, 'c', '![x](asset:signs/foot)');
  const items = {
    'signs/leg': itemOf([second], { at: 'signs/leg' }),
    'signs/hand': itemOf([first, second], { at: 'signs/hand' }),
    'signs/same': itemOf([second], { at: 'signs/same' }),
  };
  await start({ items }, { log: (line) => lines.push(line) });
  const states = (html) =>
    [...html.matchAll(/data-draft-state="(\w+)"><code>asset:signs\/(\w+)/g)].map(([, is, name]) => `${name} ${is}`);

  const html = await pageOf('/b');
  assert.deepEqual(states(html), ['arm new', 'hand earlier', 'leg different', 'foot invalid']);
  assert.match(html, /4 draft pictures, 3 on this page, 1 invalid/);
  assert.match(html, /\.foliwake\/drafts\/signs\/arm\.png<\/code>, on <a href="\/a">\/a<\/a>, <a href="\/b">/);
  assert.match(html, /matches version 1; the page shows version 2/);
  const main = /<main>.*<\/main>/s.exec(html)[0];
  assert.doesNotMatch(main, /data-foliwake-dev-drafts/);

  const failed = await getFrom('/c');
  assert.equal(failed.status, 500);
  assert.match(await failed.text(), /CONTENT_ASSET_DRAFT.*data-foliwake-dev-drafts/s);
  assert.match(await pageOf('/_dev/diagnostics'), /data-foliwake-dev-drafts/);
  assert.doesNotMatch(await pageOf('/b.plain.html'), /data-foliwake-dev-drafts/);

  const told = lines.filter((line) => line.includes('draft pictures in use'));
  assert.equal(told.length, 1, 'once while nothing changes');
  assert.match(told[0], /asset:signs\/arm new: .*\(\.foliwake\/drafts\/signs\/arm\.png; on \/a, \/b\)/);
  assert.ok(!told[0].includes('signs/unused') && !told[0].includes('signs/same'));
});

test('without a draft in use the pages have no list', T, async () => {
  await draft(cwd, 'signs/unused.png', first);
  await start({ items: { 'signs/arm': itemOf([second]) } });
  assert.doesNotMatch(await pageOf(), /dev-drafts/);
});

test('a draft is not kept among the originals of the person', T, async () => {
  await draft(cwd, 'signs/arm.png', await png(77, 7));
  await start({});
  const src = srcOf(await pageOf());
  assert.equal((await getFrom(src)).status, 200);
  const kept = await readdir(path.join(root, 'cache/originals'), { recursive: true }).catch(() => []);
  assert.ok(!kept.some((file) => src.includes(path.basename(file, '.png')) && file.endsWith('.png')), `${kept}`);
});
