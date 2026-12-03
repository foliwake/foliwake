// Art keys (src/content/art-keys.ts): `![alt](art:<key>)` resolves in `_art/<country>/` then `_art/default/`
// of the page's source root (the content root, or `<source-id>/` of a combined root), by the page's `country`
// field; an unknown key is CONTENT_IMAGE_NOT_FOUND at page:line.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp from 'sharp';

import { buildSite } from '../../dist/content/index.js';
import { artKeyOf, artVariantsOf } from '../../dist/content/art-keys.js';
import { pageMapperOf } from '../../dist/sources/mappings.js';
import { keys, page } from './helpers.js';

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

const png = (r) =>
  sharp({ create: { width: 4, height: 4, channels: 3, background: { r, g: 90, b: 40 } } })
    .png()
    .toBuffer();

async function site(files) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-art-keys-'));
  temps.push(cwd);
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(cwd, 'content', name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  return cwd;
}

const lesson = (id, country, body) =>
  `---\nid: ${id}\npath: /${id}\ntitle: T\n${country ? `country: ${country}\n` : ''}---\n\n# T\n\n${body}\n`;

test('artKeyOf and artVariantsOf', () => {
  assert.equal(artKeyOf('art:watering/can-near-bed'), 'watering/can-near-bed');
  assert.equal(artKeyOf('art:Watering/x'), null, 'upper case');
  assert.equal(artKeyOf('art:../x'), null);
  assert.equal(artKeyOf('art:x.png'), null, 'no extension in a key');
  assert.equal(artKeyOf('abcdfoo'), null, 'not an art reference');
  assert.deepEqual(artVariantsOf('am'), ['am', 'default']);
  assert.deepEqual(artVariantsOf(null), ['default']);
  assert.deepEqual(artVariantsOf('../x'), ['default']);
});

test('a key resolves to the country override, else to the default; an unknown key is reported', async () => {
  const shared = await png(10);
  const armenian = await png(200);
  const cwd = await site({
    'ge.md': lesson('ge', 'ge', '![Can](art:watering/can-near-bed)'),
    'am.md': lesson('am', 'am', '![Can](art:watering/can-near-bed)'),
    'none.md': lesson('none', null, 'Text.\n\n![Missing](art:watering/nothing-here)'),
    '_art/default/watering/can-near-bed.png': shared,
    '_art/am/watering/can-near-bed.png': armenian,
  });
  const result = await buildSite({ cwd });
  const ge = page(result, 'ge.md');
  const am = page(result, 'am.md');
  assert.deepEqual(ge.images, ['_art/default/watering/can-near-bed.png']);
  assert.deepEqual(am.images, ['_art/am/watering/can-near-bed.png']);
  const none = page(result, 'none.md');
  assert.deepEqual(keys(none.diagnostics.filter((d) => d.severity === 'error')), [
    'content/none.md:11:1 CONTENT_IMAGE_NOT_FOUND',
  ]);
  assert.match(none.diagnostics[0].message, /Art key "art:watering\/nothing-here" is unknown/);
});

test('two files for one key and an invalid key are refused', async () => {
  const bytes = await png(30);
  const cwd = await site({
    'two.md': lesson('two', null, '![A](art:a/b)'),
    'bad.md': lesson('bad', null, '![A](art:A/B)'),
    '_art/default/a/b.png': bytes,
    '_art/default/a/b.jpg': bytes,
  });
  const result = await buildSite({ cwd });
  assert.deepEqual(
    page(result, 'two.md').diagnostics.map((d) => d.code),
    ['CONTENT_IMAGE_PATH'],
  );
  assert.deepEqual(
    page(result, 'bad.md').diagnostics.map((d) => d.code),
    ['CONTENT_IMAGE_PATH'],
  );
});

// Pilot 2026-11-30: a git-markdown source next to another source is a combined root (`<source-id>/` each). Its
// pictures are in `<source-id>/_art/`, and the page's country comes from the source's mapping, not front matter.
test('in a combined root a key resolves in its source folder, by the country of the mapping', async () => {
  const georgian = await png(120);
  const text = '---\nid: git-ru\ntitle: T\n---\n\n# T\n\n![Label](art:watering/garden-no-watering-sign)\n';
  const cwd = await site({
    'lessons-git/ge/watering/ru.md': text,
    'lessons-git/_art/ge/watering/garden-no-watering-sign.png': georgian,
    'lessons-docs/intro.md': lesson('intro', null, 'Text.'),
    // Another source's picture of the same key is not this page's.
    'lessons-docs/_art/default/watering/garden-no-watering-sign.png': await png(20),
  });
  const rule = { match: 'ge/{topic}/ru.md', path: '/git/lessons/ge/{topic}/ru', metadata: { country: 'ge' } };
  const mapper = pageMapperOf([
    { prefix: 'lessons-git/', source: 'lessons-git', rules: [rule] },
    { prefix: 'lessons-docs/', source: 'lessons-docs', rules: [] },
  ]);
  const sourceRoots = ['lessons-docs', 'lessons-git'];
  const result = await buildSite({ cwd, mapper, sourceRoots });
  const git = page(result, 'lessons-git/ge/watering/ru.md');
  assert.equal(git.fields.country, 'ge', 'the country comes from the mapping');
  assert.deepEqual(
    git.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  assert.deepEqual(git.images, ['lessons-git/_art/ge/watering/garden-no-watering-sign.png']);
});

test('in a combined root a key does not resolve in another source folder or the root', async () => {
  const cwd = await site({
    'lessons-git/ru.md': lesson('git-ru', 'ge', '![Label](art:a/b)'),
    'lessons-docs/_art/ge/a/b.png': await png(40),
    '_art/ge/a/b.png': await png(50),
  });
  const result = await buildSite({ cwd, sourceRoots: ['lessons-docs', 'lessons-git'] });
  const codes = page(result, 'lessons-git/ru.md').diagnostics.map((d) => d.code);
  assert.deepEqual(codes, ['CONTENT_IMAGE_NOT_FOUND']);
});
