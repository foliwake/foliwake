// Databases from before a column, or new ones, that several processes open at once: each process works, and none finds
// a column or a table that another one just made in its way. The state database of publications and operations is in
// test/operations/detail-columns.test.js, the way through core in test/core/restored-sync.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { AccountStore } from '../../dist/accounts/store.js';
import { createBuiltinAdapter } from '../../dist/auth/builtin.js';
import { AuthStore } from '../../dist/http/auth-store.js';
import { CiKeyStore } from '../../dist/http/ci-keys.js';
import { openIntegrationStore } from '../../dist/integration/store.js';
import { openMoveStore } from '../../dist/operations/storage-move/move-store.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { beginAttempt } from '../../dist/sources/attempts.js';
import { withStateLease } from '../../dist/sources/snapshots.js';
import { openedTogether } from './opened-together.js';

const T = { timeout: 120_000 };
const COPIES = 16;
const DIGEST = `sha256:${'0'.repeat(64)}`;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-old-databases-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Copies of the database that `make` fills, without these columns and indexes, as a backup restores them. */
async function oldCopies(name, make, { columns, indexes = [] }) {
  const whole = path.join(tmp, `${name}.sqlite`);
  await make(whole);
  const db = new DatabaseSync(whole);
  try {
    for (const index of indexes) db.exec(`DROP INDEX ${index}`);
    for (const [table, column] of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    return Array.from({ length: COPIES }, (_, i) => {
      const copy = path.join(tmp, `${name}-${i}.sqlite`);
      db.prepare('VACUUM INTO ?').run(copy);
      return copy;
    });
  } finally {
    db.close();
  }
}

function assertColumns(files, columns) {
  for (const file of files) {
    const db = new DatabaseSync(file, { readOnly: true });
    const count = db.prepare('SELECT COUNT(*) AS n FROM pragma_table_info(?) WHERE name = ?');
    for (const [table, column] of columns) assert.equal(count.get(table, column).n, 1, `${file}: ${table}.${column}`);
    db.close();
  }
}

/** All processes open all copies, and each says that it could. */
async function assertAllOpen(opened, copies) {
  assert.deepEqual([...new Set(await openedTogether(opened, copies))], ['opened']);
}

test('the accounts, sites, sign-ins and CI keys of a server', T, async () => {
  const make = (file) => {
    for (const Store of [AccountStore, SqliteSiteStore, AuthStore, CiKeyStore]) new Store(file).close();
  };
  const columns = [
    ['device_requests', 'client_address'],
    ['ci_keys', 'expires_at'],
  ];
  const copies = await oldCopies('accounts', make, { columns });
  const opened = async (load) => {
    const { AccountStore } = await load('accounts/store.js');
    const { SqliteSiteStore } = await load('sites/store/sqlite.js');
    const { AuthStore } = await load('http/auth-store.js');
    const { CiKeyStore } = await load('http/ci-keys.js');
    return (file) => {
      for (const Store of [AuthStore, CiKeyStore, AccountStore, SqliteSiteStore]) new Store(file).close();
      return 'opened';
    };
  };
  await assertAllOpen(opened, copies);
  assertColumns(copies, columns);
});

test(
  'the sign-in database, new: its tables are made by a library that does not expect another process',
  T,
  async () => {
    const places = Array.from({ length: 16 }, (_, i) => path.join(tmp, `auth-${i}.sqlite`));
    const opened = async (load) => {
      const { createBuiltinAdapter } = await load('auth/builtin.js');
      const options = { publicOrigin: 'http://127.0.0.1:1', secret: 'obviously-fake-secret-0123456789abcdef' };
      const mail = { send: async () => {} };
      let client = 0; // the library counts requests by address, for the whole process
      /** The status of a try, or null when it signed the author in. */
      const signIn = async (adapter, email) => {
        client += 1;
        const link = new Request(await adapter.issueSignInLink(email, '/'));
        const answer = await adapter.handle(link, `10.0.0.${client}`);
        const cookies = answer.headers.getSetCookie().map((one) => one.split(';')[0]);
        const headers = { cookie: cookies.join('; ') };
        const identity = await adapter.identify(new Request(options.publicOrigin, { headers }));
        return identity?.email === email ? null : answer.status;
      };
      return async (file) => {
        const adapter = await createBuiltinAdapter({ ...options, file, mail, mayReceiveLink: () => true });
        const tried = [];
        try {
          // The library refuses one of two sign-ins that write at the same moment in two processes; the next try works.
          // An adapter that saw the tables half made refuses every one.
          for (let tries = 0; tries < 5; tries += 1) {
            const status = await signIn(adapter, `${process.pid}@example.com`);
            if (status === null) return 'opened';
            tried.push(status);
            await new Promise((resolve) => setTimeout(resolve, Math.random() * 100));
          }
          return `not signed in: ${tried}`;
        } finally {
          await adapter.close();
        }
      };
    };
    await assertAllOpen(opened, places);
  },
);

test('a sign-in database that a stop left without a table and its indexes is completed', T, async () => {
  const open = async (file) => {
    const options = { publicOrigin: 'http://127.0.0.1:1', secret: 'obviously-fake-secret-0123456789abcdef', file };
    const mail = { send: async () => {} };
    await (await createBuiltinAdapter({ ...options, mail, mayReceiveLink: () => true })).close();
  };
  const schemaOf = (file) => {
    const db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();
    db.close();
    return rows.map((row) => ({ ...row }));
  };
  const [whole, damaged] = ['whole', 'damaged'].map((name) => path.join(tmp, `sign-in-${name}.sqlite`));
  await open(whole);
  const indexes = schemaOf(whole).filter(({ type, sql }) => type === 'index' && sql !== null);
  assert.equal(indexes.length, 3);
  await open(damaged);
  const db = new DatabaseSync(damaged);
  db.exec('DROP TABLE verification');
  for (const { name } of indexes) db.exec(`DROP INDEX IF EXISTS "${name}"`);
  db.close();
  await open(damaged);
  assert.deepEqual(schemaOf(damaged), schemaOf(whole));
});

test('the review records of an editor integration', T, async () => {
  const columns = [
    ['commands', 'related_pages'],
    ['commands', 'confirm_command_id'],
  ];
  const copies = await oldCopies('integration', (file) => openIntegrationStore(file).close(), { columns });
  const opened = async (load) => {
    const { openIntegrationStore } = await load('integration/store.js');
    return (file) => {
      openIntegrationStore(file).close();
      return 'opened';
    };
  };
  await assertAllOpen(opened, copies);
  assertColumns(copies, columns);
});

test('the state lease, storage moves, source attempts, and a publisher with two caches', T, async () => {
  const make = async (file) => {
    openMoveStore(file).close();
    const attempt = { site: 'docs', source: 'old', configDigest: DIGEST, now: () => new Date() };
    await withStateLease({ dbPath: file }, 'test', attempt.now, async (db) => beginAttempt(db, attempt));
  };
  const columns = [
    ['state_lock', 'proc_start'],
    ['source_attempts', 'truncated'],
    ...['pause_publishing', 'last_operation', 'previous_state', 'drain_target'].map((name) => ['storage_moves', name]),
  ];
  const copies = await oldCopies('state', make, { columns, indexes: ['storage_moves_previous'] });
  const opened = async (load) => {
    const { openMoveStore } = await load('operations/storage-move/move-store.js');
    const { withStateLease } = await load('sources/snapshots.js');
    const { beginAttempt } = await load('sources/attempts.js');
    const { createPublisher } = await load('publish/index.js');
    const { createMemoryStore } = await load('store/memory.js');
    const now = () => new Date();
    const configDigest = `sha256:${'0'.repeat(64)}`;
    const cache = (target) => ({ kind: 'recording', target, purge: async () => {} });
    const purger = {
      kind: 'several',
      target: 'one, two',
      members: [cache('one'), cache('two')],
      purge: async () => {},
    };
    return async (dbPath) => {
      const attempt = { site: 'docs', source: `source-${process.pid}`, configDigest, now };
      await withStateLease({ dbPath }, 'test', now, async (db) => beginAttempt(db, attempt));
      openMoveStore(dbPath).close();
      const publisher = await createPublisher({ dbPath, store: createMemoryStore(), cwd: process.cwd(), purger });
      publisher.close();
      return 'opened';
    };
  };
  await assertAllOpen(opened, copies);
  assertColumns(copies, columns);
});
