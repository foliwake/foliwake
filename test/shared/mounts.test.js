// A folder mounted into the private folder of an operation (src/shared/mounts.ts): read through one link, whole
// after the private folder is removed, and the only kind of link the content checks follow.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import { findExactFile } from '../../dist/content/local-path.js';
import { linkProblem } from '../../dist/server/backup/data-files.js';
import { UnreadableTree } from '../../dist/shared/copy-tree.js';
import { mountFolder, mountedAt } from '../../dist/shared/mounts.js';
import { createPin } from '../../dist/shared/pins.js';

const temps = [];
let base;
let snapshot;
let tmp;

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'foliwake-mounts-'));
  temps.push(base);
  snapshot = path.join(base, 'snapshot', 'files');
  tmp = path.join(base, 'state', 'tmp');
  await mkdir(path.join(snapshot, 'pictures'), { recursive: true });
  await writeFile(path.join(snapshot, 'page.md'), '# Page\n');
  await writeFile(path.join(snapshot, 'pictures', 'one.png'), 'png');
});

const filesOf = async (folder) => (await readdir(folder, { recursive: true })).sort();

test('a mount is read through its link, and removing the pin leaves the folder behind it whole', async () => {
  const before = await filesOf(snapshot);
  const pin = await createPin(tmp, 'content-snapshot-');
  const link = path.join(pin.dir, 'content');
  await mountFolder(snapshot, link);
  assert.equal(await readFile(path.join(link, 'page.md'), 'utf8'), '# Page\n');
  const target = await readlink(link);
  assert.ok(!path.isAbsolute(target), 'a relative link: right after the state folder moved');
  const inBackup = path.relative(base, link).split(path.sep).join('/');
  assert.equal(linkProblem(inBackup, new Map([[inBackup, target]])), null, 'a backup that runs meanwhile keeps it');
  assert.equal(mountedAt(path.join(pin.dir, '.', 'content')), await realpath(snapshot), 'however it is written');
  await pin.remove();
  assert.deepEqual(await readdir(tmp), []);
  assert.equal(mountedAt(link), undefined, 'forgotten with its pin');
  assert.deepEqual(await filesOf(snapshot), before);
  assert.equal(await readFile(path.join(snapshot, 'pictures', 'one.png'), 'utf8'), 'png');
});

test('a file below a mounted folder of the content is found; below any other link it is outside', async () => {
  const pin = await createPin(tmp, 'combined-');
  const root = path.join(pin.dir, 'content');
  await mkdir(root);
  await mountFolder(snapshot, path.join(root, 'docs'));
  await symlink(snapshot, path.join(root, 'planted'), 'dir');
  const mounted = await findExactFile(root, ['docs', 'pictures', 'one.png']);
  assert.deepEqual([mounted.ok, mounted.size], [true, 3]);
  assert.deepEqual(await findExactFile(root, ['planted', 'pictures', 'one.png']), { ok: false, problem: 'outside' });
  const wrongCase = await findExactFile(root, ['docs', 'pictures', 'One.png']);
  assert.equal(wrongCase.ok, false, 'the letter case is still checked in the mounted folder');
  await pin.remove();
});

test('a root that is a mount itself holds its files; a link in the mounted folder still leads outside', async () => {
  const pin = await createPin(tmp, 'content-snapshot-');
  const root = path.join(pin.dir, 'content');
  await writeFile(path.join(base, 'secret.txt'), 'secret');
  await symlink(path.join(base, 'secret.txt'), path.join(snapshot, 'pictures', 'link.png'));
  await mountFolder(snapshot, root);
  assert.equal((await findExactFile(root, ['pictures', 'one.png'])).ok, true);
  assert.deepEqual(await findExactFile(root, ['pictures', 'link.png']), { ok: false, problem: 'outside' });
  await pin.remove();
});

test('a folder that is gone is told as a tree that cannot be read, and nothing is mounted', async () => {
  const pin = await createPin(tmp, 'content-snapshot-');
  const link = path.join(pin.dir, 'content');
  const gone = mountFolder(path.join(base, 'no-snapshot', 'files'), link);
  await assert.rejects(gone, (error) => error instanceof UnreadableTree && error.code === 'ENOENT');
  assert.equal(mountedAt(link), undefined);
  assert.deepEqual(await readdir(pin.dir), []);
  await pin.remove();
});
