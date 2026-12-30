// The two steps of opening a database that processes race for have one place each: a column that is added
// (src/shared/sqlite-columns.ts), and the write-ahead log (src/shared/sqlite-wal.ts). Written anywhere else, they fail
// when two processes open the same old or restored database at once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const FILES = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));

const filesWith = (pattern) => FILES.filter((file) => pattern.test(readFileSync(path.join(SRC, file), 'utf8'))).sort();

test('a column is added in one place', () => {
  assert.deepEqual(filesWith(/ADD COLUMN/i), ['shared/sqlite-columns.ts']);
});

test('the write-ahead log is turned on in one place, and for the caches of a source with the same wait', () => {
  assert.deepEqual(filesWith(/journal_mode\s*=\s*WAL/i), ['shared/sqlite-wal.ts', 'sources/acquisition/sqlite.ts']);
  const caches = readFileSync(path.join(SRC, 'sources/acquisition/sqlite.ts'), 'utf8');
  assert.match(caches, /retryWhileBusy\(db, \(\) => db\.exec\('PRAGMA journal_mode = WAL;'\)\)/);
});

test('a transaction is rolled back in one place: SQLite may have ended it already, and the first error counts', () => {
  assert.deepEqual(filesWith(/exec\([^)]*ROLLBACK/), ['shared/sqlite-transaction.ts']);
});

test('a table or index is only made when it is not there, but for copies made in a transaction', () => {
  const plain = filesWith(/CREATE\s+(TABLE|(UNIQUE\s+)?INDEX)\s+(?!IF NOT EXISTS)/i);
  assert.deepEqual(plain, ['publish/db-schema.ts']);
});
