// The files of a private database: 0600 whatever they were, and those that are not there are no error.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { makePrivateDatabase } from '../../dist/shared/private-database.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-private-database-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const modeOf = (file) => statSync(file).mode & 0o777;

test('a new database is private, and nothing is made beside it', () => {
  const file = path.join(dir, 'new.sqlite');
  makePrivateDatabase(file);
  assert.equal(modeOf(file), 0o600);
  assert.deepEqual(
    ['-wal', '-shm', '-journal'].filter((name) => existsSync(`${file}${name}`)),
    [],
  );
});

test('files from another umask are repaired, those that are there', () => {
  const file = path.join(dir, 'old.sqlite');
  const there = [file, `${file}-wal`, `${file}-journal`];
  for (const each of there) {
    writeFileSync(each, '');
    chmodSync(each, 0o644);
  }
  makePrivateDatabase(file);
  assert.deepEqual(there.map(modeOf), [0o600, 0o600, 0o600]);
});

test('another error is told', () => {
  assert.throws(() => makePrivateDatabase(path.join(dir, 'missing', 'a.sqlite')), /ENOENT/);
});
