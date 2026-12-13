// R3 P4 (plan D6, §4 P4): the filesystem store. C1–C5 conformance, persistence and tokens, the
// filesystem trust boundary (private root and files, links, copies, foreign files) and the failure
// classification (failed COMMIT → ambiguous, busy beyond the timeout → unavailable; the connection
// stays usable). Multi-process races and crashes are in filesystem-processes.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmodSync, chownSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';

import { StoreError } from '@foliwake/versioned-repository/store';
import { DATABASE_FILE, FilesystemStoreError, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { defineConformance } from './conformance.js';
import { defineRangedReads } from './ranged-reads.js';

const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-fs-store-'));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
/** A fresh, not yet existing root under the private base directory. */
const freshRoot = () => path.join(base, `root-${++n}`);
const open = [];
function openStore(options) {
  const store = createFilesystemStore(options);
  open.push(store);
  return store;
}
after(() => {
  for (const store of open) {
    try {
      store.close();
    } catch {
      // already closed by its test
    }
  }
});
const mode = (file) => statSync(file).mode & 0o777;
const refused = (problem) => (error) => error instanceof FilesystemStoreError && error.problem === problem;

describe('filesystem store conformance (C1–C5)', () => {
  const root = freshRoot();
  const store = openStore({ root });
  // An independent instance (its own SQLite connection) over the same root.
  const secondClient = openStore({ root });
  defineConformance(() => ({ store, secondClient }));
});

describe('filesystem store: ranged reads', () => {
  const store = openStore({ root: freshRoot() });
  defineRangedReads(() => ({ store }));
});

describe('filesystem store: objects and tokens', () => {
  test('reopen keeps objects, exact bytes, content types and tokens; the old token still matches', async () => {
    const root = freshRoot();
    const first = createFilesystemStore({ root });
    const bytes = Buffer.from([0, 1, 2, 255, 0x0a, 0x0d]);
    const created = await first.putCreateOnly('objects/raw', bytes, 'application/x-test');
    const typed = await first.putCreateOnly('objects/typed', Buffer.from('{}'));
    first.close();
    const second = openStore({ root });
    assert.equal(second.createdSchema, false);
    assert.equal(second.rootId, first.rootId);
    const got = await second.get('objects/raw');
    assert.ok(got.body.equals(bytes));
    assert.equal(got.token, created.token);
    assert.equal(got.contentType, 'application/x-test');
    assert.equal((await second.get('objects/typed')).contentType, 'application/octet-stream', 'the putCreateOnly default, as in the S3 and memory stores');
    const replaced = await second.putIfMatch('objects/raw', Buffer.from('next'), created.token);
    assert.equal(replaced.status, 'ok');
    assert.equal((await second.get('objects/raw')).contentType, 'application/json', 'the putIfMatch default, as in the S3 and memory stores');
  });

  // Stricter than S3: test/store/s3.conformance.test.js ("C8 … ABA") shows that on SeaweedFS the
  // same sequence repeats the ETag and a stale CAS succeeds. Passing here proves nothing about S3.
  test('A→B→A: the first token never matches again, although the bytes are the same', async () => {
    const store = openStore({ root: freshRoot() });
    const a = Buffer.from('A');
    const t1 = (await store.putCreateOnly('ref', a)).token;
    const t2 = (await store.putIfMatch('ref', Buffer.from('B'), t1)).token;
    const t3 = (await store.putIfMatch('ref', a, t2)).token;
    assert.equal(new Set([t1, t2, t3]).size, 3);
    assert.match(t1, /^"fs-[0-9a-f]{32}"$/, '128-bit random token');
    assert.deepEqual(await store.putIfMatch('ref', Buffer.from('C'), t1), { status: 'precondition_failed' });
    assert.equal((await store.get('ref')).token, t3);
  });

  test('keys are byte-exact and case-sensitive row keys, never paths', async () => {
    const store = openStore({ root: freshRoot() });
    for (const key of ['Key', 'key', 'KEY', 'a/../b', '../escape', '/abs', 'dir/', 'é', 'é']) {
      assert.equal((await store.putCreateOnly(key, Buffer.from(key))).status, 'created', key);
    }
    for (const key of ['Key', 'key', 'KEY', 'a/../b', '../escape', '/abs', 'dir/', 'é', 'é']) assert.equal((await store.get(key)).body.toString(), key);
    assert.deepEqual(await store.get('b'), { status: 'missing' });
  });

  test('two roots are isolated', async () => {
    const one = openStore({ root: freshRoot() });
    const two = openStore({ root: freshRoot() });
    await one.putCreateOnly('shared-name', Buffer.from('one'));
    assert.deepEqual(await two.get('shared-name'), { status: 'missing' });
    assert.notEqual(one.rootId, two.rootId);
  });

  test('stored bytes that no longer match their SHA-256 are an integrity error', async () => {
    const root = freshRoot();
    const store = openStore({ root });
    await store.putCreateOnly('k', Buffer.from('original'));
    const raw = new DatabaseSync(path.join(store.root, DATABASE_FILE));
    raw.prepare('UPDATE objects SET bytes = ? WHERE key = ?').run(Buffer.from('tampered'), 'k');
    raw.close();
    await assert.rejects(store.get('k'), (error) => error instanceof StoreError && error.kind === 'integrity');
    const isIntegrity = (error) => error instanceof StoreError && error.kind === 'integrity';
    await assert.rejects(store.getStream('k'), isIntegrity, 'a stream is checked as a get is');
    await assert.rejects(store.getStream('k', { range: 'bytes=0-1' }), isIntegrity, 'and so is a range from it');
  });
});

describe('filesystem store: permissions', () => {
  test('under a permissive umask the created root is 0700 and the database and its sidecars are 0600', async () => {
    const previous = process.umask(0);
    try {
      const store = openStore({ root: freshRoot() });
      await store.putCreateOnly('k', Buffer.from('v'));
      assert.equal(mode(store.root), 0o700);
      for (const suffix of ['', '-wal', '-shm']) assert.equal(mode(path.join(store.root, DATABASE_FILE + suffix)), 0o600, `${DATABASE_FILE}${suffix}`);
    } finally {
      process.umask(previous);
    }
  });

  for (const bits of [0o755, 0o750, 0o705, 0o770, 0o707]) {
    test(`a root with mode ${bits.toString(8)} is refused`, () => {
      const root = freshRoot();
      mkdirSync(root, { mode: 0o700 });
      chmodSync(root, bits);
      assert.throws(() => createFilesystemStore({ root }), refused('root_not_private'));
    });
  }

  for (const bits of [0o666, 0o644, 0o640, 0o604]) {
    test(`under a 0700 root, a database with mode ${bits.toString(8)} is refused and not repaired`, () => {
      const root = freshRoot();
      createFilesystemStore({ root }).close();
      const db = path.join(root, DATABASE_FILE);
      chmodSync(db, bits);
      assert.throws(() => createFilesystemStore({ root }), refused('file_not_private'));
      assert.equal(mode(db), bits, 'the mode was left as found');
    });
  }

  for (const [suffix, bits] of [['-wal', 0o644], ['-shm', 0o666], ['-wal', 0o620]]) {
    test(`a group or world readable or writable sidecar (${suffix} ${bits.toString(8)}) is refused`, async () => {
      const root = freshRoot();
      const store = openStore({ root }); // keeps the WAL sidecars in place
      await store.putCreateOnly('k', Buffer.from('v'));
      chmodSync(path.join(store.root, DATABASE_FILE + suffix), bits);
      assert.throws(() => createFilesystemStore({ root }), refused('file_not_private'));
    });
  }
});

describe('filesystem store: trust boundary', () => {
  test('a symlinked root resolves to the same store (realpath)', async () => {
    const root = freshRoot();
    const store = openStore({ root });
    await store.putCreateOnly('k', Buffer.from('v'));
    const alias = freshRoot();
    symlinkSync(root, alias);
    const viaAlias = openStore({ root: alias });
    assert.equal(viaAlias.root, store.root);
    assert.equal(viaAlias.rootId, store.rootId);
    assert.equal((await viaAlias.get('k')).body.toString(), 'v');
  });

  test('a database that is a symlink to another valid store is refused', () => {
    const other = freshRoot();
    createFilesystemStore({ root: other }).close();
    const root = freshRoot();
    mkdirSync(root, { mode: 0o700 });
    symlinkSync(path.join(other, DATABASE_FILE), path.join(root, DATABASE_FILE));
    assert.throws(() => createFilesystemStore({ root }), refused('not_regular_file'));
  });

  test('a database hard-linked from another store is refused', () => {
    const other = freshRoot();
    createFilesystemStore({ root: other }).close();
    const root = freshRoot();
    mkdirSync(root, { mode: 0o700 });
    linkSync(path.join(other, DATABASE_FILE), path.join(root, DATABASE_FILE));
    assert.throws(() => createFilesystemStore({ root }), refused('hard_linked'));
    assert.throws(() => createFilesystemStore({ root: other }), refused('hard_linked'), 'the original is refused too while the extra link exists');
  });

  for (const suffix of ['-wal', '-shm', '-journal']) {
    test(`a sidecar symlink (${suffix}) is refused`, () => {
      const root = freshRoot();
      createFilesystemStore({ root }).close();
      const target = path.join(base, `decoy-${n}${suffix}`);
      writeFileSync(target, '', { mode: 0o600 });
      symlinkSync(target, path.join(root, DATABASE_FILE + suffix));
      assert.throws(() => createFilesystemStore({ root }), refused('not_regular_file'));
    });
  }

  test('a store copied to another root is refused (its writes are never redirected)', () => {
    const original = freshRoot();
    createFilesystemStore({ root: original }).close();
    const root = freshRoot();
    mkdirSync(root, { mode: 0o700 });
    copyFileSync(path.join(original, DATABASE_FILE), path.join(root, DATABASE_FILE));
    chmodSync(path.join(root, DATABASE_FILE), 0o600);
    assert.throws(() => createFilesystemStore({ root }), refused('root_mismatch'));
  });

  test('a file that is not SQLite is refused', () => {
    const root = freshRoot();
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(path.join(root, DATABASE_FILE), 'this is not a database, just enough bytes to fill a header '.repeat(4), { mode: 0o600 });
    assert.throws(() => createFilesystemStore({ root }), refused('not_a_store'));
  });

  test('an SQLite database with an unknown schema is refused', () => {
    const root = freshRoot();
    mkdirSync(root, { mode: 0o700 });
    const file = path.join(root, DATABASE_FILE);
    writeFileSync(file, '', { mode: 0o600 });
    const raw = new DatabaseSync(file);
    raw.exec('CREATE TABLE something_else (x INTEGER)');
    raw.close();
    assert.throws(() => createFilesystemStore({ root }), refused('unknown_schema'));
  });

  test('refusing a foreign SQLite database leaves its bytes and journal mode unchanged', () => {
    const root = freshRoot();
    mkdirSync(root, { mode: 0o700 });
    const file = path.join(root, DATABASE_FILE);
    writeFileSync(file, '', { mode: 0o600 });
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE unrelated (data TEXT); INSERT INTO unrelated VALUES ('keep me')");
    raw.close();
    const before = readFileSync(file);
    assert.throws(() => createFilesystemStore({ root }), refused('unknown_schema'));
    assert.ok(readFileSync(file).equals(before), 'the refused database is byte-identical');
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(check.prepare('PRAGMA journal_mode').get().journal_mode, 'delete', 'its journal mode was not switched to WAL');
    } finally {
      check.close();
    }
  });

  // Same table names as a store, but a definition that breaks a Store guarantee. Each is refused
  // before any write, and the file is left as it was.
  const OBJECTS = (key = 'key TEXT PRIMARY KEY COLLATE BINARY', tail = ' STRICT') =>
    `CREATE TABLE objects (${key}, token TEXT NOT NULL, content_type TEXT, bytes BLOB NOT NULL, sha256 TEXT NOT NULL, written_at INTEGER)${tail}`;
  const META = 'CREATE TABLE meta (root_id TEXT NOT NULL, root_path TEXT NOT NULL, schema INTEGER NOT NULL) STRICT';
  const incompatible = {
    'NOCASE keys (Key and key would alias)': [OBJECTS('key TEXT PRIMARY KEY COLLATE NOCASE'), META],
    'keys without a primary key (duplicates possible)': [OBJECTS('key TEXT'), META],
    'a non-STRICT objects table': [OBJECTS(undefined, ''), META],
    'an extra index': [OBJECTS(), META, 'CREATE INDEX objects_token ON objects (token)'],
    'a trigger': [OBJECTS(), META, 'CREATE TRIGGER rewrite AFTER INSERT ON objects BEGIN UPDATE objects SET token = \'"fixed"\'; END'],
    'an extra table': [OBJECTS(), META, 'CREATE TABLE extra (x INTEGER)'],
  };
  for (const [name, statements] of Object.entries(incompatible)) {
    test(`a same-named schema with ${name} is refused and left unchanged`, () => {
      const root = freshRoot();
      mkdirSync(root, { mode: 0o700 });
      const file = path.join(root, DATABASE_FILE);
      writeFileSync(file, '', { mode: 0o600 });
      const raw = new DatabaseSync(file);
      raw.exec(statements.join(';\n'));
      raw.prepare('INSERT INTO meta (root_id, root_path, schema) VALUES (?, ?, ?)').run('test', realpathSync(root), 1);
      raw.close();
      const before = readFileSync(file);
      assert.throws(() => createFilesystemStore({ root }), refused('unknown_schema'));
      assert.ok(readFileSync(file).equals(before), 'unchanged');
    });
  }

  // Objects added to a real store whose names resemble SQLite's statistics tables (in SQL LIKE,
  // `_` matches any character) are still part of the schema check and refused.
  for (const [name, statement] of [
    ['a user trigger named sqlitexstat_rewrite', 'CREATE TRIGGER sqlitexstat_rewrite AFTER INSERT ON objects BEGIN UPDATE objects SET token = \'fixed\'; END'],
    ['a user table named sqlitexstat_extra', 'CREATE TABLE sqlitexstat_extra (x INTEGER)'],
  ]) {
    test(`a store with ${name} is refused`, () => {
      const root = freshRoot();
      createFilesystemStore({ root }).close();
      const raw = new DatabaseSync(path.join(root, DATABASE_FILE));
      raw.exec(statement); // the sqlite_ prefix itself is reserved by SQLite, so lookalikes are the risk
      raw.close();
      assert.throws(() => createFilesystemStore({ root }), refused('unknown_schema'));
    });
  }

  test('a store analysed by SQLite (sqlite_stat1) still opens', async () => {
    const root = freshRoot();
    const store = openStore({ root });
    await store.putCreateOnly('k', Buffer.from('v'));
    const raw = new DatabaseSync(path.join(store.root, DATABASE_FILE));
    raw.exec('ANALYZE');
    const stats = raw.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'").all();
    raw.close();
    assert.equal(stats.length, 1, 'ANALYZE created sqlite_stat1');
    const again = openStore({ root });
    assert.equal((await again.get('k')).body.toString(), 'v');
  });

  test('a root that is a file is refused', () => {
    const root = freshRoot();
    writeFileSync(root, '', { mode: 0o600 });
    assert.throws(() => createFilesystemStore({ root }), refused('root_not_directory'));
  });

  test('a root owned by another user is refused', { skip: process.getuid?.() === 0 ? false : 'needs root to give a directory to another user; not testable as an ordinary user' }, () => {
    const root = freshRoot();
    mkdirSync(root, { mode: 0o700 });
    chownSync(root, 65534, 65534); // nobody
    assert.throws(() => createFilesystemStore({ root }), refused('foreign_owner'));
  });
});

describe('filesystem store: failure classification', () => {
  test('a failed COMMIT is ambiguous, is not applied, and the connection stays usable', async () => {
    const store = openStore({ root: freshRoot() });
    store.injectFault({ op: 'putCreateOnly', key: 'k', when: 'commit' });
    await assert.rejects(store.putCreateOnly('k', Buffer.from('v')), (error) => error instanceof StoreError && error.kind === 'ambiguous');
    assert.deepEqual(await store.get('k'), { status: 'missing' }, 'resolved by a read: the rolled-back write is absent');
    const created = await store.putCreateOnly('k', Buffer.from('v'));
    assert.equal(created.status, 'created', 'the same connection writes again');
    store.injectFault({ op: 'putIfMatch', key: 'k', when: 'commit' });
    await assert.rejects(store.putIfMatch('k', Buffer.from('w'), created.token), (error) => error instanceof StoreError && error.kind === 'ambiguous');
    assert.equal((await store.get('k')).token, created.token);
    assert.equal((await store.putIfMatch('k', Buffer.from('w'), created.token)).status, 'ok');
  });

  test('a writer busy beyond the timeout makes a write unavailable (not applied); reads continue; the connection recovers', async () => {
    const root = freshRoot();
    const store = openStore({ root, busyTimeoutMs: 50 });
    await store.putCreateOnly('existing', Buffer.from('v'));
    const holder = new DatabaseSync(path.join(store.root, DATABASE_FILE));
    holder.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    try {
      await assert.rejects(store.putCreateOnly('k', Buffer.from('v')), (error) => error instanceof StoreError && error.kind === 'unavailable');
      assert.equal((await store.get('existing')).body.toString(), 'v', 'WAL readers are not blocked by the writer');
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
    assert.deepEqual(await store.get('k'), { status: 'missing' });
    assert.equal((await store.putCreateOnly('k', Buffer.from('v'))).status, 'created');
  });

  test('injected faults before a call and after a committed write (lost response)', async () => {
    const store = openStore({ root: freshRoot(), faults: [{ op: 'get', when: 'before', kind: 'unavailable' }] });
    await assert.rejects(store.get('k'), (error) => error instanceof StoreError && error.kind === 'unavailable');
    store.injectFault({ op: 'putCreateOnly', key: 'k', when: 'after' });
    await assert.rejects(store.putCreateOnly('k', Buffer.from('v')), (error) => error instanceof StoreError && error.kind === 'ambiguous');
    assert.equal((await store.get('k')).body.toString(), 'v', 'the lost response hid a committed write');
  });
});
