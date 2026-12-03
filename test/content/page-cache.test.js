// buildSite `pageCache` (src/content/page-cache.ts, F3): an unchanged page comes from the cache with the
// same result as a fresh build; a change to its bytes, its images or its selection compiles it again.
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { cachedValue, pageCacheIn, sweepPageCache } from '../../dist/content/page-cache.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { fixtureCwd } from './helpers.js';

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function temp(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function tempSite() {
  const dir = await temp('foliwake-page-cache-site-');
  await cp(path.join(fixtureCwd('site'), 'content'), path.join(dir, 'content'), { recursive: true });
  return dir;
}

// The digest of every file of a content root (what a sync knows of its materialized files).
async function digestsOf(root) {
  const digests = new Map();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    digests.set(path.relative(root, absolute).split(path.sep).join('/'), digestBytes(await readFile(absolute)));
  }
  return digests;
}

async function cacheFiles(stateDir) {
  const dir = path.join(stateDir, 'cache', 'pages');
  const names = await readdir(dir, { recursive: true }).catch(() => []);
  return names.filter((name) => name.endsWith('.json')).map((name) => path.join(dir, name));
}

// Marks every cached entry, so a result read from the cache is recognizable.
async function markEntries(stateDir) {
  for (const file of await cacheFiles(stateDir)) {
    const entry = JSON.parse(await readFile(file, 'utf8'));
    entry.page.result.title = `cached:${entry.page.result.title}`;
    await writeFile(file, JSON.stringify(entry));
  }
}

const scanOnly = () => false;

test('unrendered pages: the second build reads the cache and equals an uncached build', async () => {
  const cwd = await tempSite();
  const stateDir = await temp('foliwake-page-cache-state-');
  const pageCache = pageCacheIn(stateDir, 'test-scan', {});
  assert.ok(pageCache, 'the built engine has a build id');
  const plain = await buildSite({ cwd, renderPages: scanOnly });
  const first = await buildSite({ cwd, renderPages: scanOnly, pageCache });
  assert.deepEqual(first, plain);
  const second = await buildSite({ cwd, renderPages: scanOnly, pageCache });
  assert.deepEqual(second, plain);
  assert.ok((await cacheFiles(stateDir)).length > 0);
  await markEntries(stateDir);
  const marked = await buildSite({ cwd, renderPages: scanOnly, pageCache });
  const titled = marked.pages.filter((p) => p.title !== null);
  assert.ok(titled.length > 0 && titled.every((p) => p.title.startsWith('cached:')), 'every page came from the cache');
});

test('a changed page, another context or a page now selected for rendering is compiled again', async () => {
  const cwd = await tempSite();
  const stateDir = await temp('foliwake-page-cache-state-');
  const pageCache = pageCacheIn(stateDir, 'test-scan', {});
  await buildSite({ cwd, renderPages: scanOnly, pageCache });
  await markEntries(stateDir);
  const plain = await buildSite({ cwd, renderPages: scanOnly });
  const [changed] = plain.pages.filter((p) => p.title !== null);
  const file = path.join(cwd, 'content', ...changed.source.split('/'));
  await writeFile(file, `${await readFile(file, 'utf8')}\n\nOne more paragraph.\n`);
  const after = await buildSite({ cwd, renderPages: scanOnly, pageCache });
  const again = after.pages.find((p) => p.source === changed.source);
  assert.equal(again.title, changed.title, 'the changed page is parsed again');
  const other = await buildSite({ cwd, renderPages: scanOnly, pageCache: pageCacheIn(stateDir, 'test-other', {}) });
  assert.ok(other.pages.every((p) => !p.title?.startsWith('cached:')), 'another context shares nothing');
  const rendered = await buildSite({ cwd, renderPages: ({ id }) => id === changed.id, pageCache });
  const selected = rendered.pages.find((p) => p.id === changed.id);
  assert.notEqual(selected.body, null, 'a selected page is rendered, never taken from an unrendered entry');
});

test('rendered pages: cached by their images; a changed image renders the page again', async () => {
  const cwd = await tempSite();
  const root = path.join(cwd, 'content');
  const stateDir = await temp('foliwake-page-cache-state-');
  let digests = await digestsOf(root);
  const pageCache = pageCacheIn(stateDir, 'test-render', {}, { digestOf: (file) => digests.get(file) });
  const plain = await buildSite({ cwd });
  assert.deepEqual(await buildSite({ cwd, pageCache }), plain);
  assert.deepEqual(await buildSite({ cwd, pageCache }), plain);
  const withImages = plain.pages.find((p) => p.images.length > 0 && p.title !== null);
  assert.ok(withImages, 'the fixture has a page with images');
  await markEntries(stateDir);
  const marked = await buildSite({ cwd, pageCache });
  assert.match(marked.pages.find((p) => p.source === withImages.source).title, /^cached:/);
  digests = new Map([...digests, [withImages.images[0], 'sha256:changed']]);
  const changed = await buildSite({ cwd, pageCache });
  assert.equal(changed.pages.find((p) => p.source === withImages.source).title, withImages.title);
});

test('a page whose result depends on a missing image is never cached', async () => {
  const cwd = await temp('foliwake-page-cache-missing-');
  const root = path.join(cwd, 'content');
  await cp(path.join(fixtureCwd('site'), 'content'), root, { recursive: true });
  const stateDir = await temp('foliwake-page-cache-state-');
  const pageCache = pageCacheIn(stateDir, 'test-render', {}, { digestOf: () => 'sha256:any' });
  const text = '---\nid: missing-image\npath: /missing-image\ntitle: Missing\n---\n\n# Missing\n\n![A road](./nowhere.png)\n';
  await writeFile(path.join(root, 'missing-image.md'), text);
  const built = await buildSite({ cwd, pageCache });
  const page = built.pages.find((p) => p.id === 'missing-image');
  assert.ok(page.diagnostics.some((d) => d.code === 'CONTENT_IMAGE_NOT_FOUND'));
  await markEntries(stateDir);
  const again = await buildSite({ cwd, pageCache });
  assert.equal(again.pages.find((p) => p.id === 'missing-image').title, 'Missing');
});

test('sweep: entries older than the lifetime are removed, at most once a day', async () => {
  const cwd = await tempSite();
  const stateDir = await temp('foliwake-page-cache-state-');
  await buildSite({ cwd, renderPages: scanOnly, pageCache: pageCacheIn(stateDir, 'test-scan', {}) });
  const dir = path.join(stateDir, 'cache', 'pages');
  const count = (await cacheFiles(stateDir)).length;
  const now = Date.now();
  assert.equal(await sweepPageCache(dir, now), 0, 'fresh entries stay');
  assert.equal(await sweepPageCache(dir, now + 30 * 864e5 - 1), count, 'a month later they are swept');
  assert.equal(await sweepPageCache(dir, now + 30 * 864e5), 0, 'at most once a day');
  assert.equal((await cacheFiles(stateDir)).length, 0);
});

test('cachedValue: computed once per parts, then read from the cache', async () => {
  const stateDir = await temp('foliwake-page-cache-state-');
  let computed = 0;
  const compute = () => {
    computed += 1;
    return ['images/a.png'];
  };
  assert.deepEqual(await cachedValue(stateDir, ['refs', 'a.md', 'sha256:1'], compute), ['images/a.png']);
  assert.deepEqual(await cachedValue(stateDir, ['refs', 'a.md', 'sha256:1'], compute), ['images/a.png']);
  assert.equal(computed, 1);
  await cachedValue(stateDir, ['refs', 'a.md', 'sha256:2'], compute);
  assert.equal(computed, 2, 'other bytes: computed again');
});
