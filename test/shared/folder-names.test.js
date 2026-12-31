// The names in folders, each folder listed once for one reading (src/shared/folder-names.ts), and the exact file of a
// path by them (src/content/local-path.ts): what comes or goes after a folder was listed is told as it is on the disk.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { findExactFile } from '../../dist/content/local-path.js';
import { FolderNames } from '../../dist/shared/folder-names.js';
import { exactEntry } from '../../dist/sources/local-markdown/entries.js';
import { workCounter } from '../../tools/large-site/work.mjs';

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

/** A folder with `pictures/` and the files named in it. */
async function folderWith(...names) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-folder-names-'));
  temps.push(root);
  await mkdir(path.join(root, 'pictures'));
  for (const name of names) await writeFile(path.join(root, 'pictures', name), name);
  return root;
}

const { measure } = workCounter({});

test('a folder is listed once for all its files, and again by the next reading', async () => {
  const files = Array.from({ length: 30 }, (_, n) => `${n}.png`);
  const root = await folderWith(...files);
  const readAll = (names) => Promise.all(files.map((file) => findExactFile(root, ['pictures', file], names)));
  const shared = await measure(() => readAll(new FolderNames()));
  assert.ok(shared.result.every(({ ok, size }) => ok && size > 0));
  assert.deepEqual([shared.work.listings, shared.work.listed], [2, 31], 'the root and the folder');
  const apart = await measure(() => readAll(undefined));
  assert.deepEqual(apart.result, shared.result);
  assert.deepEqual([apart.work.listings, apart.work.listed], [60, 930], 'without it each file lists both');
});

test('a file that came after its folder was listed is found, one that went is missing', async () => {
  const root = await folderWith('old.png');
  const names = new FolderNames();
  assert.equal((await findExactFile(root, ['pictures', 'old.png'], names)).ok, true);
  await writeFile(path.join(root, 'pictures', 'new.png'), 'new');
  await rm(path.join(root, 'pictures', 'old.png'));
  assert.equal((await findExactFile(root, ['pictures', 'new.png'], names)).ok, true);
  assert.equal(await exactEntry({ root, names }, 'pictures/new.png'), 'file');
  const gone = await findExactFile(root, ['pictures', 'old.png'], names);
  assert.deepEqual([gone.ok, gone.problem, gone.near], [false, 'missing', undefined]);
  assert.equal(await exactEntry({ root, names }, 'pictures/old.png'), null);
});

test('another letter case is refused and names the first file that differs only in it', async () => {
  const root = await folderWith('Road.png', 'other.png');
  const names = new FolderNames();
  for (const known of [names, names, undefined]) {
    const found = await findExactFile(root, ['pictures', 'road.PNG'], known);
    assert.deepEqual(found, { ok: false, problem: 'missing', near: 'Road.png' });
  }
  const folder = await findExactFile(root, ['Pictures', 'Road.png'], names);
  assert.deepEqual(folder, { ok: false, problem: 'missing', near: 'pictures' });
  assert.equal(await exactEntry({ root, names }, 'pictures/road.PNG'), null);
});

test('links, folders and names that no folder lists are what they were without a shared listing', async () => {
  const root = await folderWith('road.png');
  const outside = await folderWith('secret.png');
  await symlink(path.join(outside, 'pictures', 'secret.png'), path.join(root, 'pictures', 'out.png'));
  await symlink('road.png', path.join(root, 'pictures', 'in.png'));
  const names = new FolderNames();
  const problemOf = async (...segments) => (await findExactFile(root, segments, names)).problem;
  assert.equal(await problemOf('pictures', 'out.png'), 'outside');
  assert.equal(await problemOf('pictures', 'in.png'), undefined, 'a link inside the content is followed');
  assert.equal(await problemOf('pictures'), 'not-file');
  assert.equal(await problemOf('none', 'road.png'), 'missing');
  assert.equal(await exactEntry({ root, names }, 'pictures/in.png'), 'link');
  assert.equal(await exactEntry({ root, names }, 'pictures'), null);
  assert.equal(await exactEntry({ root, names }, 'pictures/../pictures/road.png'), null);
});

/** Asks for `names` as files that the disk has, whatever its file system does with letter case. */
async function askAll(names) {
  const root = await folderWith(...Array.from({ length: 40 }, (_, n) => `road-${n}.png`));
  const folder = path.join(root, 'pictures');
  const listed = new FolderNames();
  const { result, work } = await measure(() => Promise.all(names.map((name) => listed.isExact(folder, name))));
  assert.ok(result.every((isExact) => !isExact));
  return work.listings;
}

test('a wrong letter case all over a site costs one listing more, not one for each reference', async () => {
  for (const references of [120, 360]) {
    const one = Array.from({ length: references }, () => 'ROAD-1.png');
    assert.equal(await askAll(one), 2, `${references} references to one file`);
    const many = Array.from({ length: references }, (_, n) => `ROAD-${n % 40}.png`);
    assert.equal(await askAll(many), 2, `${references} references to 40 files`);
  }
});

test('a name the folder lists in another spelling than letter case is asked about once', async () => {
  const names = new FolderNames();
  const root = await folderWith('road.png');
  const ask = () => names.isExact(path.join(root, 'pictures'), 'stra\u00dfe.png');
  const { work } = await measure(async () => {
    for (let n = 0; n < 50; n += 1) assert.equal(await ask(), false);
  });
  assert.equal(work.listings, 3);
});

test('files that come one after another are each found', async () => {
  const root = await folderWith('old.png');
  const names = new FolderNames();
  for (const name of ['old.png', 'second.png', 'third.png', 'fourth.png']) {
    await writeFile(path.join(root, 'pictures', name), name);
    assert.equal((await findExactFile(root, ['pictures', name], names)).ok, true, name);
  }
});
