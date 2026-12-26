// What `asset import --plan` finds in a folder: every use as the engine resolves it, and each thing that makes a plan
// impossible to apply (docs/contracts/media-catalog.md §13).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ImportError, readPlan, writePlan } from '../../dist/asset-import/plan.js';
import {
  T,
  entryOf,
  importSite,
  manifestFile,
  newPicture,
  page,
  readManifest,
  samplePages,
  writeManifest,
} from './import-site.js';

let t;
let sample;
before(async () => {
  t = await importSite();
}, T);
after(async () => {
  await chmod(place('closed'), 0o700).catch(() => {});
  await t?.close();
});

const fresh = async () => {
  await chmod(place('closed'), 0o700).catch(() => {});
  sample = await samplePages();
  await t.write(sample);
};
const codes = ({ problems }) => problems.map(({ code }) => code).sort();
const place = (file) => path.join(t.root, file);
const art = (name) => place(`_art/${name}.png`);
const changeManifest = async (change) => {
  const table = await readManifest(t.root);
  change(table);
  await writeManifest(t.root, table);
};

test('every use is found by the parser, with the variant of its page and its place after a rewrite', T, async () => {
  await fresh();
  const { uses, pictures, problems, unused } = await t.inventory();
  assert.deepEqual(problems, []);
  assert.deepEqual(
    uses.map(({ page: at, occ, variant, to }) => [at, occ, variant, to]),
    [
      ['/georgia', 'body:image:1', 'ge', 'ge/signs/stop'],
      ['/hero', 'block:1:image-src', 'default', 'signs/stop'],
      ['/signs', 'body:image:1', 'default', 'signs/yield'],
      ['/signs', 'body:image:2', 'default', 'signs/yield'],
      ['/signs', 'front:image', 'default', 'covers/main'],
      ['/stop', 'body:image:1', 'default', 'signs/stop'],
    ],
  );
  assert.deepEqual(pictures.map(({ to }) => to).sort(), ['covers/main', 'ge/signs/stop', 'signs/stop', 'signs/yield']);
  assert.deepEqual(unused, []);
});

/** What is wrong with the folder → what is changed in the sample, and the problems it is told as. */
const BLOCKS = {
  'a used key without an entry': [
    () => changeManifest((table) => delete table['signs/yield']),
    ['ENTRY_MISSING', 'ENTRY_MISSING'],
  ],
  'a key nobody knows': [() => writeFile(place('stop.md'), page('stop', '![x](art:signs/nowhere)')), ['ENTRY_MISSING']],
  'a picture that was not pulled': [() => rm(art('default/covers/main')), ['FILE_MISSING']],
  "a country's picture that was not pulled, where the engine falls back to the shared one": [
    () => rm(art('ge/signs/stop')),
    ['FILE_MISSING'],
  ],
  'a picture that changed on this computer': [
    async () => writeFile(art('default/covers/main'), await newPicture()),
    ['BYTES_DIFFER'],
  ],
  'an entry that pins no bytes': [
    () => changeManifest((table) => delete table['covers/main'].default.sha256),
    ['ENTRY_UNPINNED'],
  ],
  'two pictures for one path': [
    async () => {
      const bytes = await newPicture();
      await mkdir(path.dirname(art('default/ge/signs/stop')), { recursive: true });
      await writeFile(art('default/ge/signs/stop'), bytes);
      await changeManifest((table) => (table['ge/signs/stop'] = { default: entryOf(bytes) }));
      await writeFile(place('stop.md'), page('stop', '![x](art:ge/signs/stop)'));
    },
    ['TARGET_TWICE'],
  ],
  'a page that cannot be read': [() => writeFile(place('bad.md'), '---\npath: [\n---\n'), ['PAGE_UNREADABLE']],
  'a picture the catalog would give another address': [
    async () => {
      await rename(art('default/covers/main'), place('_art/default/covers/main.jpeg'));
    },
    ['PICTURE_NAMED_JPEG'],
  ],
  'a folder that cannot be read': [
    async () => {
      await mkdir(place('closed'));
      await chmod(place('closed'), 0);
    },
    ['FOLDER_UNREADABLE'],
  ],
  'a file that is no picture': [
    async () => {
      const bytes = Buffer.from('no picture');
      await writeFile(art('default/covers/main'), bytes);
      await changeManifest((table) => (table['covers/main'].default = entryOf(bytes)));
    },
    ['PICTURE_REFUSED'],
  ],
};

for (const [name, [spoil, expected]] of Object.entries(BLOCKS)) {
  test(`blocks the plan: ${name}`, T, async () => {
    await fresh();
    await spoil();
    assert.deepEqual(codes(await t.inventory()), expected);
    const plan = await t.plan();
    const told = plan.blocked.map(({ code }) => code);
    assert.ok(expected.every((code) => told.includes(code)));
    await assert.rejects(t.apply(plan), ImportError);
    assert.deepEqual(await t.items(), []);
  });
}

test('an entry of the shared library counts, and the own one wins', T, async () => {
  await fresh();
  const table = await readManifest(t.root);
  const library = path.join(t.root, '..', 'library.json');
  const others = { ...table, 'signs/yield': { default: entryOf(await newPicture()) } };
  await writeFile(library, JSON.stringify({ schema: 'foliwake-art/1', art: others }));
  await writeManifest(t.root, { 'signs/yield': table['signs/yield'] });
  assert.deepEqual((await t.inventory(library)).problems, []);
  assert.equal((await t.inventory()).problems.length, 4);
});

test('entries no page uses are told, not imported', T, async () => {
  await fresh();
  await rm(place('signs.md'));
  const plan = await t.plan();
  assert.deepEqual(plan.report.unused, ['covers/main (default)', 'signs/yield (default)']);
  assert.deepEqual(plan.rows.map(({ to }) => to).sort(), ['ge/signs/stop', 'signs/stop']);
});

test('the digest follows the pages, the manifest and the pictures', T, async () => {
  await fresh();
  const first = (await t.inventory()).digest;
  assert.equal((await t.inventory()).digest, first);
  await writeFile(place('stop.md'), page('stop', '![Stop](art:signs/stop) more'));
  const second = (await t.inventory()).digest;
  assert.notEqual(second, first);
  await writeFile(
    manifestFile(t.root),
    `${JSON.stringify({ schema: 'foliwake-art/1', art: await readManifest(t.root) })}\n`,
  );
  assert.notEqual((await t.inventory()).digest, second);
});

test('a plan is written once, and one that was changed is refused', T, async () => {
  await fresh();
  const plan = await t.plan();
  const file = path.join(t.root, '..', 'plan.json');
  await writePlan(file, plan);
  assert.deepEqual(await readPlan(file), plan);
  await assert.rejects(writePlan(file, plan), /never changed/);
  const [first, ...rest] = plan.uses;
  await writeFile(file, JSON.stringify({ ...plan, uses: [{ ...first, variant: 'default' }, ...rest] }));
  await assert.rejects(readPlan(file), /changed after it was made/);
});
