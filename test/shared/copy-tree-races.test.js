// Copying a folder that changes meanwhile (src/shared/copy-tree.ts, source-tree.ts): what became a symbolic link is
// never followed, wherever it stands, and what was opened is what is copied.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import { copyTree } from '../../dist/shared/copy-tree.js';

const temps = [];
let root;
let outside;
let copy;

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

/** A folder with `inner/page.md`, and another with a file of the same name that must never be copied. */
beforeEach(async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-copy-races-')));
  temps.push(dir);
  root = path.join(dir, 'content');
  outside = path.join(dir, 'outside');
  copy = path.join(dir, 'copy');
  for (const [folder, text] of Object.entries({ [path.join(root, 'inner')]: 'inside', [outside]: 'secret' })) {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'page.md'), text);
  }
});

/** Copies the folder; `change` runs once, right after `fs[name]` answered for a path that ends with `end`. */
async function copyWhile(name, end, change) {
  const real = fs[name];
  let isDone = false;
  mock.method(fs, name, async (asked, ...rest) => {
    const answer = await real(asked, ...rest);
    if (!isDone && String(asked).endsWith(end)) {
      isDone = true;
      await change();
    }
    return answer;
  });
  syncBuiltinESMExports();
  try {
    return await copyTree(root, copy).catch((error) => error);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    assert.ok(isDone, 'the folder really changed');
  }
}

/** Every text of the copy, by its path. */
async function copied() {
  const entries = await readdir(copy, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => !entry.isDirectory())
    .map(({ parentPath, name }) => path.join(parentPath, name));
  return Promise.all(files.map((file) => readFile(file, 'utf8')));
}

const page = () => path.join(root, 'inner', 'page.md');
const replaceByLink = async (place, target) => {
  await rename(place, `${place}.before`);
  await symlink(target, place);
};

async function assertRefused(result, code) {
  assert.equal(result?.name, 'UnreadableTree', String(result));
  assert.equal(result.code, code);
  assert.deepEqual(
    (await copied()).filter((text) => text !== 'inside'),
    [],
    'nothing from outside',
  );
}

test('a file that became a link after its folder was listed is refused', async () => {
  const change = () => replaceByLink(page(), path.join(outside, 'page.md'));
  await assertRefused(await copyWhile('readdir', 'inner', change), 'ELOOP');
});

test('a folder that became a link after it was listed above is refused', async () => {
  const change = () => replaceByLink(path.join(root, 'inner'), outside);
  await assertRefused(await copyWhile('readdir', 'content', change), 'ELOOP');
});

test('a folder that became a link after its files were listed is refused, though they are regular files there', async () => {
  const change = () => replaceByLink(path.join(root, 'inner'), outside);
  await assertRefused(await copyWhile('readdir', 'inner', change), 'ELOOP');
});

test('a folder that another one replaced is refused too', async () => {
  const change = async () => {
    await rename(path.join(root, 'inner'), path.join(root, 'before'));
    await rename(outside, path.join(root, 'inner'));
  };
  await assertRefused(await copyWhile('readdir', 'inner', change), 'ESTALE');
});

test('a link that takes the place of an open file is not copied: the open file is', async () => {
  const real = fs.copyFile;
  mock.method(fs, 'copyFile', async (...args) => {
    await rm(page(), { force: true });
    await symlink(path.join(outside, 'page.md'), page());
    return real(...args);
  });
  syncBuiltinESMExports();
  try {
    await copyTree(root, copy);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await copied(), ['inside']);
});

test('a file that an editor saves meanwhile, as a new file in its place, is copied whole', async () => {
  const change = async () => {
    await writeFile(`${page()}.new`, 'saved');
    await rename(`${page()}.new`, page());
  };
  assert.ok(!((await copyWhile('open', 'page.md', change)) instanceof Error));
  assert.deepEqual(await copied(), ['saved']);
});

test('a pipe in the place of a file is refused and not waited for', { timeout: 10_000 }, async () => {
  const change = async () => {
    await rm(page());
    execFileSync('mkfifo', [page()]);
  };
  await assertRefused(await copyWhile('readdir', 'inner', change), 'EINVAL');
});
