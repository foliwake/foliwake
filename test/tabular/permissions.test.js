// A file that is replaced keeps its owner, its group and its permission bits; where the owner or the group cannot be
// given to the new file, nothing is replaced.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmodSync, chownSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { buildTable } from '../../dist/tabular/key-build.js';
import { keepPermissions } from '../../dist/tabular/permissions.js';

const T = { timeout: 30_000, skip: process.platform === 'win32' };

let folder;
let file;
let replaced;
beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'foliwake-permissions-'));
  file = path.join(folder, 'new');
  replaced = path.join(folder, 'old');
  writeFileSync(file, 'new');
  writeFileSync(replaced, 'old');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const modeOf = (name) => statSync(name).mode & 0o777;

describe('keepPermissions', T, () => {
  test('nothing to replace: the new file stays as it is', async () => {
    rmSync(replaced);
    chmodSync(file, 0o640);
    await keepPermissions(file, replaced);
    assert.equal(modeOf(file), 0o640);
  });

  test('the bits of the old file, stricter or wider', async () => {
    for (const mode of [0o600, 0o640, 0o664]) {
      chmodSync(replaced, mode);
      await keepPermissions(file, replaced);
      assert.equal(modeOf(file), mode);
    }
  });

  test('the group of the old file', async (t) => {
    const other = process.getgroups().find((gid) => gid !== statSync(file).gid);
    if (other === undefined) return t.skip('this user is in one group only');
    chownSync(replaced, process.getuid(), other);
    chmodSync(replaced, 0o640);
    await keepPermissions(file, replaced);
    assert.equal(statSync(file).gid, other);
    assert.equal(modeOf(file), 0o640);
  });

  for (const [who, change] of [
    ['the owner', { uid: 54_321 }],
    ['the group', { gid: 54_321 }],
  ]) {
    for (const code of ['EPERM', 'EIO']) {
      test(`${who} cannot be given (${code}): the build stops, and the old file is as it was`, async (t) => {
        const { lstat } = fs;
        t.mock.method(fs, 'lstat', async (name) => Object.assign(await lstat(name), change));
        const chown = t.mock.method(fs, 'chown', async () => {
          throw Object.assign(new Error('refused'), { code });
        });
        const table = path.join(folder, 't.csv');
        writeFileSync(table, 'id\n1\n');
        const out = path.join(folder, 'old.fwix');
        writeFileSync(out, 'before');
        chmodSync(out, 0o604);
        const size = { blockSize: 4096, memoryBytes: 1 << 20 };
        const options = { inputs: [table], out, key: 'id', program: 'foliwake', given: [], ...size };
        const text =
          /old\.fwix belongs to another user or group.*write to another name, or remove the old file first\.$/;
        await assert.rejects(
          buildTable(options, () => {}),
          text,
        );
        assert.equal(chown.mock.callCount(), 1);
        assert.equal(readFileSync(out, 'utf8'), 'before');
        assert.equal(modeOf(out), 0o604);
        assert.deepEqual(readdirSync(folder).sort(), ['new', 'old', 'old.fwix', 't.csv']);
      });
    }
  }

  test('when the old file cannot be looked at, that is the error', async (t) => {
    const failure = Object.assign(new Error('a disk error'), { code: 'EIO' });
    t.mock.method(fs, 'lstat', async () => {
      throw failure;
    });
    await assert.rejects(keepPermissions(file, replaced), (error) => error === failure);
  });
});
