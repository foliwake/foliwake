// A site whose content comes from snapshots (a Git or Drive source, a sent project folder): an operation for one page
// reads the snapshots where they are. It links and copies no file, lists no folder of the other pages and opens, for
// each page that did not change, only its entry of the page cache. Counted at two sizes, with the way before as the
// control; and both ways must store the same bytes and tell the same errors.
// By hand at a real size: FOLIWAKE_LARGE_SITE_PAGES=5000 node --test test/large-site/in-place.test.js
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { digestBytes } from '../../dist/shared/canonical.js';
import { linkTree } from '../../dist/shared/copy-tree.js';
import { manifestPages } from '../../dist/sources/snapshot-manifest.js';
import { openStage } from '../../tools/large-site/stage.mjs';
import { REPO, cleanupAll } from '../publish/helpers.js';
import { LARGE, SMALL } from './counts.js';

/** The way before: a link for each file of a snapshot, every folder listed and every page read. */
const BEFORE = { readInPlace: false };

/**
 * How often an operation reads the pages of the site: the publisher once, and on a site with several sources the
 * check of their owners before it. Each reading opens one cache entry for a page that did not change. These numbers
 * only go down.
 */
const READINGS = { single: 1, synced: 2 };
const SOURCES = { single: 1, synced: 2 };

after(cleanupAll);

/**
 * The counts of a preview and a publication of one changed page. Another page went first: the first preview and the
 * first publication of a site parse every page.
 */
async function worksAt(pages, sources, reading) {
  const stage = await openStage({ pages, sources, reading });
  const [, first, one] = stage.site.pages;
  await stage.write(first, 2);
  await stage.write(one, 2);
  await stage.sync('content');
  await stage.preview([first.id]);
  await stage.publish([first.id]);
  const { work: preview } = await stage.measure(() => stage.preview([one.id]));
  const { work: publication } = await stage.measure(() => stage.publish([one.id]));
  return { preview, publication };
}

const atBothSizes = async (sources, reading) => ({
  small: await worksAt(SMALL, sources, reading),
  large: await worksAt(LARGE, sources, reading),
});

/** Fails unless the operation read the snapshots where they are, at both sizes. */
function assertReadInPlace(what, small, large, sources) {
  for (const [pages, work] of [
    [SMALL, small],
    [LARGE, large],
  ]) {
    assert.equal(work.placed, 0, `${what} at ${pages} pages: ${work.placed} files were copied or linked`);
    assert.equal(work.mounted, SOURCES[sources], `${what} at ${pages} pages: one mount for each source`);
  }
  assert.equal(large.listings, small.listings, `${what}: the folders of the changed page, whatever the site holds`);
  const opened = (large.opened - small.opened) / (LARGE - SMALL);
  const most = READINGS[sources];
  assert.ok(opened <= most, `${what}: ${opened.toFixed(2)} files opened for each page of the site, at most ${most}`);
}

for (const sources of ['single', 'synced']) {
  test(`one page, ${SOURCES[sources]} synced source(s): no file is linked, no unchanged page is opened`, async () => {
    const { small, large } = await atBothSizes(sources);
    for (const operation of ['preview', 'publication']) {
      assertReadInPlace(`${operation}, ${sources}`, small[operation], large[operation], sources);
    }
  });
}

test('control: the way before links every file, lists every folder and opens every page', async () => {
  const { small, large } = await atBothSizes('synced', BEFORE);
  for (const operation of ['preview', 'publication']) {
    const [atSmall, atLarge] = [small[operation], large[operation]];
    assert.throws(() => assertReadInPlace(operation, atSmall, atLarge, 'synced'), /files were copied or linked/);
    assert.ok(atLarge.placed >= LARGE * 3, 'each page and its two pictures');
    assert.ok(atLarge.listings > atSmall.listings, `${atSmall.listings} folders listed, then ${atLarge.listings}`);
    const opened = (atLarge.opened - atSmall.opened) / (LARGE - SMALL);
    assert.ok(opened >= READINGS.synced * 2, `${opened.toFixed(2)} files for each page: the page and its cache entry`);
  }
});

const DIGEST = `sha256:${'a'.repeat(64)}`;

test('the pages of a manifest are those a listing of the snapshot finds, with the digests of their files', async () => {
  const stage = await openStage({ pages: 30, sources: 'single' });
  const source = path.join(stage.config.stateDir, 'sources', 'content');
  const { snapshot } = JSON.parse(await readFile(path.join(source, 'selected.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(source, 'snapshots', snapshot, 'manifest.json'), 'utf8'));
  const files = path.join(source, 'snapshots', snapshot, 'files');
  const listed = (await readdir(files, { recursive: true })).filter((file) => file.endsWith('.md')).sort();
  const pages = manifestPages(manifest);
  assert.deepEqual(
    pages.map(([file]) => file),
    listed.map((file) => file.split(path.sep).join('/')),
  );
  assert.equal(pages.length, 31, 'the home page and the generated ones');
  for (const [file, digest] of pages) assert.equal(digest, digestBytes(await readFile(path.join(files, file))));
  const hidden = { 'a.md': DIGEST, '.git/b.md': DIGEST, 'c/.d.md': DIGEST, 'e.png': DIGEST };
  assert.deepEqual(manifestPages({ files: hidden }), [['a.md', DIGEST]], 'what a listing passes over is no page');
});

/** Records named by a random ID, or holding one or a time: not compared byte for byte (see releasesOf). */
const NAMED_AT_RANDOM = /^(preview\/)?(refs|site-releases|provenance|code-provenance)\//;

const maskedOf = (text) =>
  text
    .replace(/\b(sr|op|ss)_[0-9A-Za-z]+/g, '$1_*')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'time')
    .replace(/\b[0-9a-f]{40}\b/g, 'commit');

/** Every stored object that is named by its content, with its bytes. */
async function storedOf(stage) {
  const stored = {};
  for (const key of stage.store
    .keys()
    .filter((name) => !NAMED_AT_RANDOM.test(name))
    .sort()) {
    stored[key] = (await stage.store.get(key)).body.toString('base64');
  }
  return stored;
}

/** The release records, which are named by a random ID: their texts with IDs, times and commits masked, sorted. */
async function releasesOf(stage) {
  const records = [];
  for (const key of stage.store.keys().filter((name) => /^(preview\/)?site-releases\//.test(name))) {
    records.push(maskedOf((await stage.store.get(key)).body.toString('utf8')));
  }
  return records.sort();
}

/** What an operation answered or threw, without the IDs and times that differ from run to run. */
async function toldBy(work) {
  try {
    return JSON.parse(maskedOf(JSON.stringify((await work()) ?? null)));
  } catch (error) {
    const { code, message, diagnostics } = error;
    return JSON.parse(maskedOf(JSON.stringify({ threw: { code, message, diagnostics } })));
  }
}

const folderOf = (stage, source) => path.join(path.dirname(stage.config.stateDir), source);

/** Two pages of the engine's own fixture content, with a component and a picture, below a path the source owns. */
async function addFixturePages(stage) {
  const folder = folderOf(stage, 'content');
  await cp(path.join(REPO, 'content', 'images'), path.join(folder, 'en', 'images'), { recursive: true });
  for (const name of ['help', 'questions']) {
    const text = await readFile(path.join(REPO, 'content', `${name}.md`), 'utf8');
    await writeFile(path.join(folder, 'en', `${name}.md`), text.replace(`path: /${name}`, `path: /en/${name}`));
  }
  await stage.sync('content');
}

const MOVED_NOTE = '---\nid: note\npath: /notes/second\ntitle: Note\n---\n\n# Note\n';

/** A page of one source links a page of the other, which then moves: only now the link leads nowhere. */
async function linkThatBreaks(stage, page, tell) {
  await appendFile(path.join(folderOf(stage, 'content'), page.file), '\n[The note](/notes/first)\n');
  await stage.sync('content');
  await tell('publication of a page that links the other source', () => stage.publish([page.id]));
  await writeFile(path.join(folderOf(stage, 'notes'), 'first.md'), MOVED_NOTE);
  await stage.sync('notes');
  await tell('publication after the linked page moved', () => stage.publish([page.id]));
  await tell('preview of every page after it', () => stage.preview());
}

/**
 * The way before for a site with one source, whose snapshot the publisher linked itself: a link for each file in a
 * folder of pins, which the publisher then lists and reads.
 */
async function linkedPin({ root, pinWithLinks }) {
  await mkdir(pinWithLinks, { recursive: true });
  const dir = await mkdtemp(path.join(pinWithLinks, 'content-snapshot-'));
  const contentRoot = path.join(dir, 'content');
  await linkTree(root, contentRoot);
  return { contentRoot, remove: () => rm(dir, { recursive: true, force: true }) };
}

/** How each kind of site was read before. */
const WAY_BEFORE = { single: { reading: BEFORE, pin: linkedPin }, synced: { reading: BEFORE } };

/** Previews and publications of a small site, then what goes wrong; what each told, and what is stored. */
async function storyOf(sources, way = {}) {
  const stage = await openStage({ pages: 45, sources, ...way });
  const [, second, third] = stage.site.pages;
  const told = {};
  const tell = async (name, work) => (told[name] = await toldBy(work));
  await addFixturePages(stage);
  await tell('preview of the fixture pages', () => stage.preview(['help', 'questions']));
  await stage.edit(second, 2);
  await tell('preview of one page', () => stage.preview([second.id]));
  await tell('publication of it and a fixture page', () => stage.publish([second.id, 'questions']));
  await tell('preview of every page', () => stage.preview());
  await tell('a page that is not there', () => stage.preview(['nowhere']));
  if (sources === 'synced') await linkThatBreaks(stage, third, tell);
  return { told, stored: await storedOf(stage), releases: await releasesOf(stage) };
}

for (const sources of ['single', 'synced']) {
  test(`${sources}: read in place, the operations tell and store what they did before`, async () => {
    const inPlace = await storyOf(sources);
    const before = await storyOf(sources, WAY_BEFORE[sources]);
    assert.deepEqual(inPlace.told, before.told);
    assert.deepEqual(Object.keys(inPlace.stored), Object.keys(before.stored));
    assert.deepEqual(inPlace.stored, before.stored);
    assert.deepEqual(inPlace.releases, before.releases);
    assert.ok(Object.keys(inPlace.stored).length > 200, 'bodies, pictures and content releases were compared');
  });
}
