// The pin of a content folder nobody changes (src/publish/snapshot.ts): mounted and read by what is known of its
// files, it gives the pages, their file names and every diagnostic that a copy of the same folder gives, also from
// the page cache and for pages with problems.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { pinSnapshot } from '../../dist/publish/snapshot.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { workCounter } from '../../tools/large-site/work.mjs';
import { ROAD } from '../sources/helpers.js';

const compilation = { codeRelease: `cd_${'a'.repeat(64)}`, pack: null, templates: null, authoring: null };

const page = (id, pagePath, body) => `---\nid: ${id}\npath: ${pagePath}\ntitle: ${id}\n---\n\n# ${id}\n\n${body}\n`;

/** Pages that are right, and pages with each kind of problem a site check or a file check tells. */
const PAGES = {
  'index.md': page('home', '/', 'Home. [A](/guides/a) and [nowhere](/guides/none).'),
  'guides/a.md': page('a', '/guides/a', '![Road](../images/road.jpg)'),
  'guides/b.md': page('b', '/guides/b', '![Gone](../images/gone.jpg) and ![Case](../images/Road.jpg)'),
  'guides/twin-1.md': page('twin', '/guides/twin-1', 'One of two.'),
  'guides/twin-2.md': page('twin', '/guides/twin-2', 'The other.'),
  'guides/same-path.md': page('same', '/guides/a', 'The path of another page.'),
  'guides/no-front-matter.md': '# No front matter\n',
  'guides/outside.md': page('outside', '/guides/outside', '![Out](../../outside.jpg)'),
  '.hidden/skipped.md': page('hidden', '/hidden', 'Never a page.'),
};

const { measure } = workCounter({});
let base;
let cwd;
let known;

before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'foliwake-pin-in-place-'));
  cwd = path.join(base, 'site');
  const digests = new Map();
  for (const [file, text] of Object.entries(PAGES)) {
    const absolute = path.join(cwd, 'content', file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
    if (!file.startsWith('.')) digests.set(file, digestBytes(Buffer.from(text)));
  }
  await mkdir(path.join(cwd, 'content', 'images'));
  await writeFile(path.join(cwd, 'content', 'images', 'road.jpg'), await readFile(ROAD));
  known = { pages: [...digests.keys()], digests };
});
after(() => rm(base, { recursive: true, force: true }));

/** The pages and diagnostics of one pin, and what it took; a state folder of its own keeps the page cache apart. */
async function pinned(name, pageIds, options) {
  const state = path.join(base, name);
  const pin = () =>
    pinSnapshot({
      cwd,
      contentRoot: path.join(cwd, 'content'),
      pageIds,
      compilation,
      pageCacheStateDir: state,
      ...options,
    });
  const { result: snapshot, work } = await measure(pin);
  const { pages, diagnostics } = snapshot.site;
  const prepared = [];
  for (const one of pages.filter(({ body }) => body !== null)) prepared.push(await snapshot.prepareEntry(one));
  await snapshot.dispose();
  return { site: { pages, diagnostics }, prepared, work };
}

const inPlace = (name, pageIds) => pinned(name, pageIds, { pinWithLinks: path.join(base, name, 'tmp'), known });
const copied = (name, pageIds) => pinned(name, pageIds, { pinWithLinks: null });

for (const [what, pageIds] of [
  ['every page', null],
  ['one page', ['a']],
]) {
  test(`${what}: a mounted folder gives what its copy gives, the first time and from the page cache`, async () => {
    const name = what.replace(' ', '-');
    const copy = await copied(`copied-${name}`, pageIds);
    const codes = new Set(copy.site.diagnostics.map(({ code }) => code));
    assert.ok(codes.has('CONTENT_ID_DUPLICATE') && codes.has('CONTENT_PATH_DUPLICATE'), [...codes].join(' '));
    assert.ok(
      copy.site.pages.every(({ file }) => file.startsWith('content/')),
      'files are named below `content`',
    );
    assert.ok(!copy.site.pages.some(({ source }) => source.startsWith('.hidden')), 'a hidden folder has no pages');
    for (const round of ['first', 'again']) {
      const mounted = await inPlace(`mounted-${name}`, pageIds);
      assert.deepEqual(mounted.site, copy.site, round);
      assert.deepEqual(mounted.prepared, copy.prepared, round);
      assert.deepEqual([mounted.work.placed, mounted.work.mounted], [0, 1], 'one link, no file copied');
    }
    assert.ok(copy.work.placed >= Object.keys(PAGES).length, 'the copy places every file');
  });
}

test('a page that did not change is not opened again: its digest is known, the page cache has its result', async () => {
  await inPlace('mounted-counted', ['a']);
  const { work } = await inPlace('mounted-counted', ['a']);
  const cached = (await readdir(path.join(base, 'mounted-counted', 'cache', 'pages'), { recursive: true })).filter(
    (file) => file.endsWith('.json'),
  ).length;
  assert.ok(cached >= known.pages.length - 1, `${cached} pages kept`);
  const pagesOpened = work.opened - cached;
  assert.ok(pagesOpened <= 4, `${pagesOpened} files opened besides the cache: the chosen page, and its picture`);
});

test('a page the cache does not have under its known digest is read and parsed from its file', async () => {
  const stale = new Map(known.digests).set('guides/twin-1.md', digestBytes(Buffer.from('other bytes')));
  const options = { pinWithLinks: path.join(base, 'mounted-stale', 'tmp'), known: { ...known, digests: stale } };
  const first = await pinned('mounted-stale', ['a'], options);
  const twin = first.site.pages.find(({ source }) => source === 'guides/twin-1.md');
  assert.equal(twin.id, 'twin', 'not in the cache under that digest: read and parsed from its file');
});

/** What is written to the log of the server while `work` runs. */
async function loggedBy(work) {
  const lines = [];
  const { error } = console;
  console.error = (...told) => lines.push(told.join(' '));
  try {
    return { result: await work(), lines };
  } finally {
    console.error = error;
  }
}

test('a page damaged before its first parse is read as it is, told and not kept; repaired, it is right', async () => {
  const file = path.join(cwd, 'content', 'index.md');
  const idOf = ({ site }) => site.pages.find(({ source }) => source === 'index.md').id;
  await writeFile(file, '# Written over by hand\n');
  try {
    const damaged = await loggedBy(() => inPlace('mounted-damaged', ['a']));
    const copy = await copied('copied-damaged', ['a']);
    assert.deepEqual(damaged.result.site, copy.site, 'what a copy of the damaged folder gives');
    assert.equal(idOf(damaged.result), null);
    assert.equal(damaged.lines.length, 1, damaged.lines.join('\n'));
    assert.match(damaged.lines[0], /content\/index\.md: this file of a synced source was changed by hand/);
  } finally {
    await writeFile(file, PAGES['index.md']);
  }
  const repaired = await loggedBy(() => inPlace('mounted-damaged', ['a']));
  assert.equal(
    idOf(repaired.result),
    'home',
    'nothing of the damaged bytes was kept under the digest of the right ones',
  );
  assert.deepEqual(repaired.lines, []);
  assert.deepEqual(repaired.result.site, (await copied('copied-repaired', ['a'])).site);
});
