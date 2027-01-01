// A site whose content comes from snapshots (a Git or Drive source, a sent project folder): an operation for one page
// reads the snapshots where they are. It links and copies no file, lists no folder of the other pages and opens, for
// each page that did not change, only its entry of the page cache. Counted at two sizes, with the way before as the
// control; and both ways must store the same bytes and tell the same errors.
// By hand at a real size: FOLIWAKE_LARGE_SITE_PAGES=5000 node --test test/large-site/in-place.test.js
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { appendFile, cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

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

/** The counts of a preview and a publication of one changed page, after the first ones of the site parsed all. */
async function worksAt(pages, sources, reading) {
  const stage = await openStage({ pages, sources, reading });
  const one = stage.site.pages[1];
  await stage.edit(one, 2);
  await stage.preview([one.id]);
  await stage.publish([one.id]);
  await stage.edit(one, 3);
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
  for (const [pages, work] of [[SMALL, small], [LARGE, large]]) {
    assert.equal(work.placed, 0, `${what} at ${pages} pages: ${work.placed} files were copied or linked`);
    assert.equal(work.mounted, SOURCES[sources], `${what} at ${pages} pages: one mount for each source`);
  }
  assert.equal(large.listings, small.listings, `${what}: the folders of the changed page, whatever the site holds`);
  const opened = (large.opened - small.opened) / (LARGE - SMALL);
  const most = READINGS[sources];
  assert.ok(opened <= most, `${what}: ${opened.toFixed(2)} files opened for each page of the site, at most ${most}`);
}

for (const sources of ['single', 'synced']) {
  test(`one page of a site with ${SOURCES[sources]} synced source(s): no file is linked, no unchanged page opened`, async () => {
    const { small, large } = await atBothSizes(sources);
    for (const operation of ['preview', 'publication']) {
      assertReadInPlace(`${operation}, ${sources}`, small[operation], large[operation], sources);
    }
  });
}

test('control: the way before links every file and opens every page, and the rule says so', async () => {
  const { small, large } = await atBothSizes('synced', BEFORE);
  for (const operation of ['preview', 'publication']) {
    const check = () => assertReadInPlace(operation, small[operation], large[operation], 'synced');
    assert.throws(check, /files were copied or linked/);
    assert.ok(large[operation].placed >= LARGE * 3, 'each page and its two pictures');
    const opened = (large[operation].opened - small[operation].opened) / (LARGE - SMALL);
    assert.ok(opened >= READINGS.synced * 2, `${opened.toFixed(2)} files for each page: the page and its cache entry`);
  }
});

test('control: a snapshot that is listed and read page by page lists its folders and opens two files a page', async () => {
  const { small, large } = await atBothSizes('single', BEFORE);
  const check = () => assertReadInPlace('preview', small.preview, large.preview, 'single');
  assert.throws(check, /the folders of the changed page, whatever the site holds/);
  const opened = (large.preview.opened - small.preview.opened) / (LARGE - SMALL);
  assert.ok(opened >= READINGS.single * 2, `${opened.toFixed(2)} files for each page: the page and its cache entry`);
});

/** Records named by a random ID, or holding one or a time: compared with those masked (maskedOf). */
const NAMED_AT_RANDOM = /^(preview\/)?(refs|site-releases|provenance|code-provenance)\//;

const maskedOf = (text) =>
  text
    .replace(/\b(sr|op|ss)_[0-9A-Za-z]+/g, '$1_*')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'time')
    .replace(/\b[0-9a-f]{40}\b/g, 'commit');

/** Every stored object that is named by its content, with its bytes. */
async function storedOf(stage) {
  const stored = {};
  for (const key of stage.store.keys().filter((name) => !NAMED_AT_RANDOM.test(name)).sort()) {
    stored[key] = (await stage.store.get(key)).body.toString('base64');
  }
  return stored;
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

/** Previews and publications of a small site, then what goes wrong; what each told, and what is stored. */
async function storyOf(sources, reading) {
  const stage = await openStage({ pages: 45, sources, reading });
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
  return { told, stored: await storedOf(stage) };
}

for (const sources of ['single', 'synced']) {
  test(`${sources}: read in place, the operations tell and store what they did before`, async () => {
    const inPlace = await storyOf(sources);
    const before = await storyOf(sources, BEFORE);
    assert.deepEqual(inPlace.told, before.told);
    assert.deepEqual(Object.keys(inPlace.stored), Object.keys(before.stored));
    assert.deepEqual(inPlace.stored, before.stored);
    assert.ok(Object.keys(inPlace.stored).length > 200, 'bodies, pictures and content releases were compared');
  });
}
