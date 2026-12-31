// What reading the content costs at two sizes, in folders listed, names they gave and files copied: a folder is listed
// for a reading and not for each file in it, and an operation copies the content once. The sites here are flat: all
// pages of a language, their pictures and their data files lie in one folder, where a listing for each file grows with
// the square of the site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { findExactFile } from '../../dist/content/local-path.js';
import { buildSite } from '../../dist/content/site.js';
import { dataSettingsOfExtensions } from '../../dist/files/kinds.js';
import { createSession } from '../../dist/sources/local-markdown/index.js';
import { largeSite, writeFolder } from '../../tools/large-site/site.mjs';
import { openStage } from '../../tools/large-site/stage.mjs';
import { workCounter } from '../../tools/large-site/work.mjs';
import { cleanupAll } from '../publish/helpers.js';
import { LARGE, SMALL, assertLinear } from './counts.js';

const FLAT = { textsPerFolder: Infinity };
const DATA_EXTENSIONS = ['.geojson'];
const GEOJSON = '{"type":"FeatureCollection","features":[]}\n';
const LIMITS = { maxItems: 100_000, maxPageBytes: 1024 * 1024, maxMediaBytes: 1024 * 1024 };

const { measure } = workCounter({});
const temps = [];

/** A flat site as a folder, each page with a data file of its own too. */
async function flatFolder(pages) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-flat-'));
  temps.push(cwd);
  const root = path.join(cwd, 'content');
  const site = largeSite({ pages, ...FLAT });
  await writeFolder(site, root);
  for (const page of site.pages) {
    const file = path.join(root, page.file);
    await writeFile(path.join(path.dirname(file), `${page.id}.geojson`), GEOJSON);
    await appendFile(file, `\n[Map](./${page.id}.geojson)\n`);
  }
  return { cwd, root, site };
}

/** Every page rendered, its pictures and its data file checked. */
async function build({ cwd, root }) {
  const { pages, diagnostics } = await buildSite({
    cwd,
    contentRoot: root,
    data: dataSettingsOfExtensions(DATA_EXTENSIONS),
  });
  assert.deepEqual(diagnostics, []);
  for (const page of pages) assert.deepEqual([page.images.length, Object.keys(page.data).length], [2, 1]);
}

/** A scan of the folder as a source: every page read, then every file it offers. */
async function scan({ root, site }) {
  const session = createSession({ root }, { sourceId: 'content' });
  const op = { signal: new AbortController().signal, limits: LIMITS };
  const { scanId } = await session.beginScan({ kind: 'all' }, op);
  for (const { id } of site.pages) {
    const asked = { scanId, nativeId: id, pageId: id, dataExtensions: DATA_EXTENSIONS };
    const { kind, media } = await session.readPage(asked, op);
    assert.deepEqual([kind, media.length], ['ready', 3]);
    for (const { handle } of media) {
      const read = await session.readMedia({ scanId, nativeId: id, handle }, op);
      assert.equal(read.kind, 'ready');
    }
  }
  await session.close();
}

/** The same questions without a shared listing: how it was before. */
async function askEachFile({ root, site }) {
  for (const page of site.pages) {
    const folder = path.posix.dirname(page.file).split('/');
    for (const picture of page.pictures) await findExactFile(root, [...folder, 'pictures', `${picture}.png`]);
  }
}

let small;
let large;
before(async () => {
  small = await flatFolder(SMALL);
  large = await flatFolder(LARGE);
});
after(async () => {
  await cleanupAll();
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function worksOf(run) {
  const { work: atSmall } = await measure(() => run(small));
  const { work: atLarge } = await measure(() => run(large));
  return [atSmall, atLarge];
}

for (const [name, run] of Object.entries({ 'a build of every page': build, 'a scan of a source': scan })) {
  test(`${name} of a flat site lists each folder a fixed number of times`, async () => {
    const [atSmall, atLarge] = await worksOf(run);
    assertLinear(name, atSmall, atLarge, ['listed']);
    assert.equal(atLarge.listings, atSmall.listings, 'the same folders, whatever is in them');
  });
}

test('control: a listing for each file grows faster than the site', async () => {
  const [atSmall, atLarge] = await worksOf(askEachFile);
  assert.throws(() => assertLinear('each file', atSmall, atLarge, ['listed']), /grew faster than the site/);
});

/** The second source, the check that each source's folder is there, and the folder of pins. */
const OTHER_LISTINGS = 4;

const foldersOf = async (root) => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return 1 + entries.filter((entry) => entry.isDirectory()).length;
};

/** The pages the publisher keeps, beside its state database; the scan of the sources keeps its own elsewhere. */
const cachedPages = async ({ config }) => {
  const publisher = path.dirname(config.dbPath);
  assert.notEqual(publisher, config.stateDir);
  const names = await readdir(path.join(publisher, 'cache', 'pages'), { recursive: true });
  return names.filter((name) => name.endsWith('.json')).length;
};

test('a preview copies the content once, and the next one finds the pages that did not change', async () => {
  const stage = await openStage({ pages: SMALL });
  const [first, second] = stage.site.pages;
  const { work: opening } = await stage.measure(() => stage.openContent());
  assert.ok(opening.placed >= SMALL * 3, 'each page and its two pictures');
  const folders = await foldersOf(stage.config.sources[0].settings.root);
  assert.ok(opening.listings <= folders + OTHER_LISTINGS, `${opening.listings} listings for ${folders} folders`);
  await stage.edit(first, 2);
  const { work: preview } = await stage.measure(() => stage.preview([first.id]));
  assert.equal(preview.placed, opening.placed, 'the publisher reads the copy the opening made');
  const known = await cachedPages(stage);
  assert.ok(known >= SMALL - 1, `${known} pages kept: all but the one that was rendered`);
  await stage.edit(second, 2);
  await stage.preview([second.id]);
  const added = (await cachedPages(stage)) - known;
  assert.ok(added <= 4, `${added} pages were read anew, for one changed page and one no longer selected`);
});

test('a preview of every page of a flat site lists no folder for a picture', async () => {
  const listingsAt = async (pages) => {
    const stage = await openStage({ pages, ...FLAT });
    const { work } = await stage.measure(() => stage.preview());
    return work;
  };
  const [atSmall, atLarge] = [await listingsAt(SMALL / 4), await listingsAt((SMALL / 4) * 3)];
  assert.equal(atLarge.listings, atSmall.listings);
  assert.ok(atLarge.listed <= atSmall.listed * 3.1, `${atSmall.listed} names, then ${atLarge.listed}`);
});
