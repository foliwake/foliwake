// The check of a local Markdown source's folder (src/sources/working-folder.ts): what its error says here and
// in an answer for another computer.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { toCoreFailure } from '../../dist/core/index.js';
import { openWorkingFolder } from '../../dist/sources/working-folder.js';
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
});
