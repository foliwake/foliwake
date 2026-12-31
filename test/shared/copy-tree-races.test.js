// Copying a folder that changes meanwhile (src/shared/copy-tree.ts, source-tree.ts): a folder is read through its
// opening and never through its path, so nothing that is put in the place of a folder or file leads out of the tree.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import { copyTree, linkTree } from '../../dist/shared/copy-tree.js';
import { MAX_DEPTH } from '../../dist/shared/source-tree.js';

const temps = [];
let root;
let outside;
let copy;

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

/** `content/outer/inner/page.md`, and beside it a folder with the same names whose text must never be copied. */
beforeEach(async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-copy-races-')));
  temps.push(dir);
  root = path.join(dir, 'content');
  outside = path.join(dir, 'outside');
  copy = path.join(dir, 'copy');
  for (const [folder, text] of Object.entries({ [root]: 'inside', [outside]: 'secret' })) {
    await mkdir(path.join(folder, 'outer', 'inner'), { recursive: true });
    await writeFile(path.join(folder, 'outer', 'inner', 'page.md'), text);
  }
});

const outer = () => path.join(root, 'outer');
const inner = () => path.join(outer(), 'inner');
const page = () => path.join(inner(), 'page.md');
const outsideOf = (place) => path.join(outside, path.relative(root, place));

/** Puts a link to the same place outside where a file or folder of the tree was; `undo` puts it back. */
async function replaceByLink(place) {
  await rename(place, `${place}.before`);
  await symlink(outsideOf(place), place);
  return async () => {
    await rm(place);
    await rename(`${place}.before`, place);
  };
}

/**
 * Runs `run` with `fs[name]` watched: `before(asked)` and `after(asked, answer)` say whether this is the call, and
 * `change` runs once, right before or right after it.
 */
async function during(name, { before = () => false, after: isAfter = () => false, change }, run) {
  const real = fs[name];
  let isDone = false;
  const changeOnce = async (isNow) => {
    if (isDone || !isNow) return;
    isDone = true;
    await change();
  };
  mock.method(fs, name, async (asked, ...rest) => {
    await changeOnce(before(String(asked)));
    const answer = await real(asked, ...rest);
    await changeOnce(isAfter(String(asked), answer));
    return answer;
  });
  syncBuiltinESMExports();
  try {
    return await run().catch((error) => error);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    assert.ok(isDone, 'the folder really changed');
  }
}

const copyDuring = (name, when) => during(name, when, () => copyTree(root, copy));
const lists = (name) => (asked, entries) => entries.some((entry) => entry.name === name);
const endsWith = (end) => (asked) => asked.endsWith(end);

/** Every text of the copy. */
async function copied() {
  const entries = await readdir(copy, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => !entry.isDirectory())
    .map(({ parentPath, name }) => path.join(parentPath, name));
  return Promise.all(files.map((file) => readFile(file, 'utf8')));
}

async function assertRefused(result, code) {
  assert.equal(result?.name, 'UnreadableTree', String(result));
  assert.equal(result.code, code);
  assert.deepEqual(
    (await copied()).filter((text) => text !== 'inside'),
    [],
    'nothing from outside',
  );
}

async function assertCopiedInside(result) {
  assert.ok(!(result instanceof Error), String(result));
  assert.deepEqual(await copied(), ['inside']);
}

test('a file that became a link after its folder was listed is refused', async () => {
  const change = () => replaceByLink(page());
  await assertRefused(await copyDuring('readdir', { after: lists('page.md'), change }), 'ELOOP');
});

test('a folder that became a link after it was listed above is refused', async () => {
  const change = () => replaceByLink(inner());
  await assertRefused(await copyDuring('readdir', { after: lists('inner'), change }), 'ELOOP');
});

for (const [label, place] of Object.entries({ copyTree, linkTree })) {
  test(`${label}: a folder above that became a link after it was opened leads nowhere else`, async () => {
    const when = { after: endsWith('/outer'), change: () => replaceByLink(outer()) };
    await assertCopiedInside(await during('open', when, () => place(root, copy)));
  });
}

test('the folder of a file that is a link only while the file is opened leads nowhere else', async () => {
  let undo;
  const real = fs.open;
  const isPage = endsWith('/page.md');
  mock.method(fs, 'open', async (asked, ...rest) => {
    if (isPage(String(asked))) undo = await replaceByLink(inner());
    return real(asked, ...rest).finally(() => (isPage(String(asked)) ? undo() : undefined));
  });
  syncBuiltinESMExports();
  try {
    await copyTree(root, copy);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(undo, 'the folder really changed');
  assert.deepEqual(await copied(), ['inside']);
});

test('a folder that another one replaces after it was opened is the one that is copied', async () => {
  const change = async () => {
    await rename(inner(), `${inner()}.before`);
    await rename(outsideOf(inner()), inner());
  };
  await assertCopiedInside(await copyDuring('open', { after: endsWith('/inner'), change }));
});

test('a folder that is removed after it was opened, with a link in its name, never leads outside', async () => {
  const empty = path.join(outer(), 'empty');
  await mkdir(empty);
  const change = async () => {
    await rm(empty, { recursive: true });
    await symlink(outsideOf(inner()), empty);
  };
  const result = await copyDuring('open', { after: endsWith('/empty'), change });
  // Linux names a removed folder still, and lists nothing in it; macOS does not, and the copy stops.
  if (process.platform === 'darwin') await assertRefused(result, 'ESTALE');
  else await assertCopiedInside(result);
});

/** `open` whose folders named `name` say that they lie on another volume, one that names no open folder. */
function onAnotherVolume(name) {
  const real = fs.open;
  return async (asked, ...rest) => {
    const handle = await real(asked, ...rest);
    if (!String(asked).endsWith(`/${name}`)) return handle;
    const stat = handle.stat.bind(handle);
    mock.method(handle, 'stat', async (options) => {
      const info = await stat(options);
      return Object.defineProperty(info, 'dev', { value: info.dev + 1000n });
    });
    return handle;
  };
}

test('a volume that names no open folder, below a root that does, is read by its paths', async () => {
  mock.method(fs, 'open', onAnotherVolume('inner'));
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await copyTree(root, copy), ['outer/inner/page.md']);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await copied(), ['inside']);
});

test('a link that takes the place of an open file is not copied: the open file is', async () => {
  const change = async () => {
    await rm(page());
    await symlink(outsideOf(page()), page());
  };
  await assertCopiedInside(await copyDuring('open', { after: endsWith('/page.md'), change }));
});

test('a file that an editor saves meanwhile, as a new file in its place, is copied as it was opened', async () => {
  const change = async () => {
    await writeFile(`${page()}.new`, 'saved');
    await rename(`${page()}.new`, page());
  };
  await assertCopiedInside(await copyDuring('open', { after: endsWith('/page.md'), change }));
});

test('a pipe in the place of a file is refused and not waited for', { timeout: 10_000 }, async () => {
  const change = async () => {
    await rm(page());
    execFileSync('mkfifo', [page()]);
  };
  await assertRefused(await copyDuring('readdir', { after: lists('page.md'), change }), 'EINVAL');
});

test('a tree whose root is a link is refused', async () => {
  await symlink(root, `${root}.link`);
  const result = await copyTree(`${root}.link`, copy).catch((error) => error);
  assert.equal(result?.name, 'UnreadableTree', String(result));
  assert.equal(result.code, 'ELOOP');
});

/** The name the system has for an open folder or file: where there is none, a folder is read by its path. */
const isOwnName = (asked) => asked.startsWith('/proc/self/fd/') || asked.startsWith('/.vol/');

/** Runs `run` on a system that has no name for an open folder. */
async function withoutOwnNames(run) {
  const real = fs.stat;
  let asked = 0;
  mock.method(fs, 'stat', async (file, ...rest) => {
    if (!isOwnName(String(file))) return real(file, ...rest);
    asked += 1;
    throw Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
  });
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    assert.ok(asked > 0, 'the names were asked for');
  }
}

test('where the system has no name for an open folder, the tree is copied by its paths', async () => {
  const placed = await withoutOwnNames(() => copyTree(root, copy));
  assert.deepEqual(placed, ['outer/inner/page.md']);
  assert.deepEqual(await copied(), ['inside']);
});

for (const [what, place] of Object.entries({ file: page, folder: inner })) {
  test(`copied by its paths, a ${what} that became a link after it was listed is refused all the same`, async () => {
    const when = { after: lists(path.basename(place())), change: () => replaceByLink(place()) };
    await assertRefused(await withoutOwnNames(() => copyDuring('readdir', when)), 'ELOOP');
  });
}

/** A chain of `count` folders below the root, with a page in the last. */
async function deepTree(count) {
  const last = path.join(root, ...Array.from({ length: count }, () => 'd'));
  await mkdir(last, { recursive: true });
  await writeFile(path.join(last, 'deep.md'), 'inside');
}

test(`a tree is read ${MAX_DEPTH} folders deep, and a deeper one is refused`, async () => {
  await deepTree(MAX_DEPTH);
  const placed = await copyTree(root, copy);
  assert.ok(placed.includes(`${'d/'.repeat(MAX_DEPTH)}deep.md`));
  await rm(copy, { recursive: true, force: true });
  await deepTree(MAX_DEPTH + 1);
  await assertRefused(await copyTree(root, copy).catch((error) => error), 'ENAMETOOLONG');
});

/** The files this process has open. */
const openFiles = async () => (await readdir(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd')).length;

test('every folder and file that was opened is closed, after a copy and after a refused one', async () => {
  await deepTree(20);
  const before = await openFiles();
  await copyTree(root, copy);
  assert.equal(await openFiles(), before);
  await rm(copy, { recursive: true, force: true });
  await deepTree(MAX_DEPTH + 1);
  await assertRefused(await copyTree(root, copy).catch((error) => error), 'ENAMETOOLONG');
  assert.equal(await openFiles(), before);
});
