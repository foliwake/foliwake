// How long opening a database waits (src/shared/sqlite-wal.ts), and that no way out leaves a connection open.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';

import { AccountStore } from '../../dist/accounts/store.js';
import { createBuiltinAdapter } from '../../dist/auth/builtin.js';
import { createBranchManager } from '../../dist/branches/index.js';
import { openBranchDatabase } from '../../dist/branches/db.js';
import { createExecutor } from '../../dist/core/operations/executor.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { AuthStore } from '../../dist/http/auth-store.js';
import { CiKeyStore } from '../../dist/http/ci-keys.js';
import { openIntegrationStore } from '../../dist/integration/store.js';
import { openMoveStore } from '../../dist/operations/storage-move/move-store.js';
import { openDatabase } from '../../dist/publish/db.js';
import { createPublisher } from '../../dist/publish/index.js';
import { retryWhileBusy } from '../../dist/shared/sqlite-wal.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { AcquisitionCache } from '../../dist/sources/acquisition/cache.js';
import { withStateLease } from '../../dist/sources/snapshots.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { operator } from '../core/helpers.js';

const T = { timeout: 60_000 };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-sqlite-wal-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let files = 0;
const newFile = () => path.join(tmp, `${(files += 1)}.sqlite`);

// Writes for a while, then reads on: each of the two is in the way of the write-ahead log.
const HOLDER = `
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.argv[1]);
  db.exec('CREATE TABLE t (a); BEGIN ' + process.argv[2] + '; INSERT INTO t VALUES (1)');
  console.log('held');
  setTimeout(() => {
    db.exec('COMMIT; BEGIN');
    db.prepare('SELECT * FROM t').all();
  }, 300);
  setInterval(() => db, 1000);`;

/** How long a wait of a second was, against a writer with this lock and a reader after it; null: it got in between. */
async function waitAgainst(lock) {
  const file = newFile();
  const args = ['--no-warnings', '-e', HOLDER, file, lock];
  const holder = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const db = new DatabaseSync(file);
  let started = 0;
  try {
    await once(holder.stdout, 'data');
    db.exec('PRAGMA busy_timeout = 4321');
    started = performance.now();
    retryWhileBusy(db, () => db.exec('PRAGMA journal_mode = WAL'), 1000);
    return null;
  } catch (error) {
    assert.match(error.message, /locked/);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 4321, 'the usual wait is back');
    return performance.now() - started;
  } finally {
    db.close();
    holder.kill('SIGKILL');
  }
}

// An exclusive writer makes one statement wait twice: for its lock, and for that of the reader after it.
for (const lock of ['IMMEDIATE', 'EXCLUSIVE']) {
  test(`the wait ends at its limit: a writer (${lock}), then a reader`, T, async () => {
    let took = null;
    // The holder has no lock for a moment between the two; a wait that ends there says nothing.
    for (let tries = 0; took === null && tries < 10; tries += 1) took = await waitAgainst(lock);
    // The limit, a few pieces of 100 ms for the last try, and room for a busy machine; far below the usual wait.
    assert.ok(took > 700 && took < 2500, `${took} ms`);
  });
}

test('another error is not tried again', () => {
  const db = new DatabaseSync(':memory:');
  let tries = 0;
  const step = () => {
    tries += 1;
    throw new Error('something else');
  };
  assert.throws(() => retryWhileBusy(db, step), /something else/);
  assert.equal(tries, 1);
  db.close();
});

/** The connections that `work` opened and left open. `limit`: the pages each may have, as on a full disk. */
async function leftOpen(work, { limit } = {}) {
  const { exec } = DatabaseSync.prototype;
  const seen = new Set();
  DatabaseSync.prototype.exec = function (sql) {
    if (!seen.has(this)) {
      seen.add(this);
      if (limit !== undefined) exec.call(this, `PRAGMA max_page_count = ${limit}`);
    }
    return exec.call(this, sql);
  };
  try {
    await work();
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  assert.ok(seen.size > 0, 'a database was opened');
  return [...seen].filter((db) => db.isOpen).length;
}

const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
const auth = { publicOrigin: 'http://127.0.0.1:1', secret: 'obviously-fake-secret-0123456789abcdef' };

const CACHE = {
  binding: { provider: 'github', repository: 'https://github.com/example/pages', subfolder: '' },
  maxCacheBytes: 1 << 20,
  keepResults: 2,
};

describe('no connection stays open', T, () => {
  const OPENERS = {
    'the publisher database': (file) => openDatabase(file),
    'a publisher': (dbPath) => createPublisher({ dbPath, store: createMemoryStore(), cwd: tmp }),
    'the operations': (file) => openOperationTable(file),
    'the branch database': (file) => openBranchDatabase(file),
    'the branch manager': (dbPath) => createBranchManager({ dbPath, store: createMemoryStore() }),
    'the storage moves': (file) => openMoveStore(file),
    'the state lease': (dbPath) =>
      withStateLease(
        { dbPath },
        'test',
        () => new Date(),
        async () => {},
      ),
    'the accounts': (file) => new AccountStore(file),
    'the sites': (file) => new SqliteSiteStore(file),
    'the sign-ins of the command line': (file) => new AuthStore(file),
    'the CI keys': (file) => new CiKeyStore(file),
    'the sign-in database': (file) =>
      createBuiltinAdapter({ ...auth, file, mail: { send: async () => {} }, mayReceiveLink: () => true }),
    'the integration store': (file) => openIntegrationStore(file),
    'the cache of a source': (root) => AcquisitionCache.open({ ...CACHE, root: `${root}-cache` }),
  };
  for (const [name, opener] of Object.entries(OPENERS)) {
    test(`when the disk is full: ${name}`, async () => {
      const work = () => assert.rejects(async () => opener(newFile()), /full/);
      assert.equal(await leftOpen(work, { limit: 1 }), 0);
    });
  }

  test('a disk that is full later on is said, not that there is nothing to roll back', async () => {
    const table = await openOperationTable(newFile());
    const input = { text: 'x'.repeat(200_000) };
    const names = { kind: 'sync', org: 'o', site: 's', principal: 'p', idempotencyKey: null, requestHash: 'h' };
    const accept = () => table.accept({ ...names, input, leaseUntil: 0, now: new Date() });
    await leftOpen(async () => assert.throws(accept, /full/), { limit: 1 });
    table.close();
  });

  const runtime = (dbPath) => ({
    logDetail: () => {},
    sites: async () => [site],
    siteSettings: async () => ({ dbPath }),
  });
  const submission = (dbPath, more) => {
    const request = { runtime: runtime(dbPath), grant: operator, site, kind: 'sync', input: { site: 'acme' } };
    return { ...request, idempotencyKey: 'one-key-0001', ...more };
  };

  test('when a request is refused: another one with the key, a check, or an executor that is closed', async () => {
    const executor = createExecutor({ handlers: { sync: async () => ({ outcome: { state: 'succeeded' } }) } });
    const dbPath = newFile();
    const refusals = {
      IDEMPOTENCY_CONFLICT: { input: { site: 'acme', full: true } },
      'not now': {
        idempotencyKey: null,
        check: () => {
          throw new Error('not now');
        },
      },
    };
    const left = await leftOpen(async () => {
      await executor.submit(submission(dbPath));
      for (const [message, more] of Object.entries(refusals)) {
        const refused = executor.submit(submission(dbPath, more));
        await assert.rejects(refused, (error) =>
          `${error.code} ${error.coreError?.code} ${error.message}`.includes(message),
        );
      }
      await executor.close();
      await assert.rejects(executor.submit(submission(dbPath)), /closed/);
    });
    assert.equal(left, 0);
  });
});
