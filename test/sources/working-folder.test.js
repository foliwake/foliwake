// The check of a local Markdown source's folder (src/sources/working-folder.ts): what its error says here and
// in an answer for another computer.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import fs, { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { after, before, describe, mock, test } from 'node:test';

import { linkTree } from '../../dist/shared/copy-tree.js';
import { toCoreFailure } from '../../dist/core/index.js';
import { messageForOthers } from '../../dist/sources/source-error.js';
import { copyWorkingFolder, openWorkingFolder } from '../../dist/sources/working-folder.js';
import { removeDir, tempDir } from './helpers.js';

const isRoot = process.getuid?.() === 0;

describe('the folder of a local Markdown source', () => {
  let dir;
  before(async () => {
    dir = await tempDir('working-folder');
  });
  after(() => removeDir(dir));

  const problemOf = async (name) => {
    const source = { id: 'other', settings: { root: path.join(dir, name) } };
    return openWorkingFolder(source).then(
      () => null,
      (error) => error,
    );
  };

  test('a folder is fine, also an empty one', async () => {
    await mkdir(path.join(dir, 'empty'));
    assert.equal(await problemOf('empty'), null);
  });

  test('a file in its place is named as one', async () => {
    await writeFile(path.join(dir, 'a-file'), 'x');
    const error = await problemOf('a-file');
    assert.equal(error.code, 'SOURCE_FOLDER_MISSING');
    assert.match(error.message, /source "other".*a-file is not a folder/);
  });

  test(
    'a folder that cannot be read: the advice is about its rights',
    { skip: isRoot && 'root reads all' },
    async () => {
      const locked = path.join(dir, 'locked');
      await mkdir(locked, { mode: 0o000 });
      try {
        const error = await problemOf('locked');
        assert.match(
          error.message,
          /cannot be read \(EACCES\)\. Let the account that runs this command read the folder/,
        );
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );

  test('an answer for another computer names the source, never the folder', async () => {
    const { code, message } = toCoreFailure(await problemOf('server folder')).coreError;
    assert.equal(code, 'SOURCE_FOLDER_MISSING');
    assert.match(message, /source "other" does not exist/);
    assert.ok(!message.includes('server folder') && !message.includes(dir), message);
  });

  test('a part that cannot be read stops the copy; trouble on the side of the copy is not blamed on it', async () => {
    const source = { id: 'other', settings: { root: path.join(dir, 'private whole') } };
    const part = path.join(source.settings.root, 'a part');
    await mkdir(part, { recursive: true });
    await writeFile(path.join(part, 'page.md'), 'x');
    await writeFile(path.join(dir, 'in-the-way'), 'x');
    const beside = await copyWorkingFolder(source, path.join(dir, 'in-the-way', 'copy')).catch((error) => error);
    assert.equal(beside.code, 'ENOTDIR');
    assert.doesNotMatch(messageForOthers(beside), /in-the-way|private whole/);
    if (isRoot) return;
    for (const [unreadable, mode] of [
      [part, 0o000],
      [path.join(part, 'page.md'), 0o000],
    ]) {
      await chmod(unreadable, mode);
      try {
        const error = await copyWorkingFolder(source, path.join(dir, 'copy')).catch((caught) => caught);
        assert.equal(error.code, 'SOURCE_FOLDER_MISSING');
        assert.match(error.message, /private whole/);
        assert.match(error.shown, /source "other": a file or folder in it could not be read \(EACCES\)/);
        assert.doesNotMatch(error.shown, /private whole|a part/);
      } finally {
        await chmod(unreadable, 0o700);
      }
    }
  });

  /** A source with one page, and a copy of it during which `fs[name]` is `replacement(page, the real one)`. */
  async function copiedWhile(replacements, copy = copyWorkingFolder) {
    const root = await mkdtemp(path.join(dir, 'swapped '));
    const page = path.join(root, 'page.md');
    await writeFile(page, 'x');
    for (const [name, replacement] of Object.entries(replacements)) {
      mock.method(fs, name, replacement(page, fs[name]));
    }
    syncBuiltinESMExports();
    try {
      const source = { id: 'other', settings: { root } };
      return await copy(source, path.join(await mkdtemp(path.join(dir, 'copy-')), 'tree')).catch((error) => error);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
  }

  const failure = (code, syscall) => Object.assign(new Error(`${code}: ${syscall} '/a place'`), { code, syscall });
  /** Whether a path is the page of the source and not its copy (`…/tree/page.md`), however its folder is named. */
  const isPage = (file) => /(?<!\/tree)\/page\.md$/.test(String(file));
  const intoFolder =
    (page, real) =>
    async (from, ...rest) => {
      if (isPage(from, page)) {
        await rm(page, { recursive: true, force: true });
        await mkdir(page);
      }
      return real(from, ...rest);
    };
  const refusing = (code) => () => async () => {
    throw failure(code, 'copyfile');
  };
  /** `open` whose handles fail at `method`, those of the source (`read`) or those of the copy (`write`). */
  const failing = (method, code) => (page, open) => async (file, flags) => {
    const handle = await open(file, flags);
    const concerned = isPage(file, page) === (method === 'read');
    if (concerned) mock.method(handle, method, () => Promise.reject(failure(code, method)));
    return handle;
  };

  test('a file replaced by a folder while it is copied is trouble of the source', async () => {
    const error = await copiedWhile({ open: intoFolder });
    assert.equal(error.code, 'SOURCE_FOLDER_MISSING', String(error));
    assert.match(error.shown, /source "other": a file or folder in it could not be read \(EISDIR\)/);
    const linked = await copiedWhile({ copyFile: intoFolder }, ({ settings }, to) => linkTree(settings.root, to));
    assert.equal(linked.name, 'UnreadableTree', String(linked));
  });

  test('a file that may be read and cannot be is trouble of the source', async () => {
    const error = await copiedWhile({ copyFile: refusing('EIO'), open: failing('read', 'EIO') });
    assert.equal(error.code, 'SOURCE_FOLDER_MISSING', String(error));
    assert.match(error.shown, /could not be read \(EIO\)/);
  });

  test('a write that fails is trouble of the copy, whatever the first error was', async () => {
    for (const code of ['ENOSPC', 'EIO']) {
      const error = await copiedWhile({ copyFile: refusing('EIO'), open: failing('write', code) });
      assert.deepEqual([error.name, error.code, error.syscall], ['Error', code, 'write']);
    }
  });

  test('no file handles left is no trouble of the source', async () => {
    const error = await copiedWhile({ copyFile: refusing('EMFILE'), open: refusing('EMFILE') });
    assert.deepEqual([error.name, error.code], ['Error', 'EMFILE']);
  });

  test('no file handles left is no missing folder: in the first check, its address, and a folder inside', async () => {
    const outOf = (code, at) => (page, real) => async (asked, options) => {
      if (at(String(asked), page)) throw failure(code, 'scandir');
      return real(asked, options);
    };
    const places = {
      readdir: (asked, page) => asked === path.dirname(page),
      realpath: (asked, page) => asked === path.dirname(page),
      nested: (asked) => asked.endsWith('inside'),
    };
    const withFolder = async (source, to) => {
      await mkdir(path.join(source.settings.root, 'inside'));
      return copyWorkingFolder(source, to);
    };
    for (const code of ['EMFILE', 'ENFILE']) {
      for (const [place, at] of Object.entries(places)) {
        const name = place === 'nested' ? 'open' : place; // a folder inside is opened, and listed by that opening
        const error = await copiedWhile({ [name]: outOf(code, at) }, withFolder);
        assert.deepEqual([error.name, error.code], ['Error', code], place);
      }
    }
  });

  test('a failure that passes: the second try copies the file whole', async () => {
    for (const copy of [copyWorkingFolder, ({ settings }, to) => linkTree(settings.root, to)]) {
      let copied = null;
      const result = await copiedWhile({ copyFile: refusing('EIO'), link: refusing('EIO') }, async (source, to) => {
        await copy(source, to);
        copied = await readFile(path.join(to, 'page.md'), 'utf8');
      });
      assert.equal(result, undefined, String(result));
      assert.equal(copied, 'x');
    }
  });
});
