// A file that is replaced keeps its owner, its group and its permission bits; where the group cannot be kept, the other
// group gets no more than everybody has.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmodSync, chownSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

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

  test('a group that cannot be kept: the other one gets what everybody has', async (t) => {
    const { lstat } = fs;
    t.mock.method(fs, 'lstat', async (name) => Object.assign(await lstat(name), { gid: 54_321 }));
    t.mock.method(fs, 'chown', async () => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    });
    for (const [before, after] of [
      [0o640, 0o600],
      [0o664, 0o644],
      [0o660, 0o600],
      [0o604, 0o604],
      [0o666, 0o666],
    ]) {
      chmodSync(replaced, before);
      await keepPermissions(file, replaced);
      assert.equal(modeOf(file), after, before.toString(8));
    }
  });

  test('when the old file cannot be looked at, that is the error', async (t) => {
    const failure = Object.assign(new Error('a disk error'), { code: 'EIO' });
    t.mock.method(fs, 'lstat', async () => {
      throw failure;
    });
    await assert.rejects(keepPermissions(file, replaced), (error) => error === failure);
  });
});
