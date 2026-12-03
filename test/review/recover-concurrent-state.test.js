// Regression (fixed): nothing enforced the "one publisher per
// state directory" rule. `recover` run while another command was between
// `commit_pending` and its CAS resent that operation's CAS; the original
// process then moved the same, committed operation back to `rebasing` and
// `noop` (contract §3.5 forbids leaving a committed state).
//
// Fix: every mutating publisher call holds a lease in the state database
// (src/shared/state-lock.js); a second writer waits, or fails with
// STATE_LOCKED after its wait; a lease of a dead process is taken over; and
// saveIntent refuses to move an operation out of a committed state.
//
// The first tests use two publishers in one process; the process tests use
// real child processes on a real bucket (local SeaweedFS), including a holder
// killed with SIGKILL in commit_pending.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { openBranchDatabase } from '../../dist/branches/db.js';
import { openDatabase } from '../../dist/publish/db.js';
import { createPublisher } from '../../dist/publish/index.js';
import { breakStateLock, createStateLock } from '../../dist/shared/state-lock.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { cleanupAll, dbIn, helpPage, live, makeWorkspace, open, setup, writeContent } from '../publish/helpers.js';
import { cli, dropBucket, ENDPOINT, reviewBucket, storeReachable } from './helpers.js';

after(cleanupAll);

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'state-writer-child.mjs');
const COMMITTED = ['committed', 'invalidation_pending', 'done'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (file) => access(file).then(() => true, () => false);
async function until(fn, ms = 20000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(20);
  }
}

test('recover() concurrent with an in-flight publish waits for the lease; the operation stays committed', async () => {
  const { ws, store, publisher: recoverer } = await setup({ lockWaitMs: 300 });
  await writeContent(ws, 'help.md', helpPage('Version two.'));
  let reachedCas;
  const atCas = new Promise((resolve) => (reachedCas = resolve));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  // Second writer on the SAME state directory (e.g. a second terminal).
  const worker = await open(ws, store, { dbPath: dbIn(ws), hooks: { beforeCas: async () => { reachedCas(); await gate; } } });
  try {
    const running = worker.publish({ pages: ['help'], requestedBy: 'terminal-1' });
    await atCas; // terminal-1 has written commit_pending and is about to send its CAS
    await assert.rejects(recoverer.recover(), (error) => error.code === 'STATE_LOCKED' && /Another command holds this state directory: pid \d+/.test(error.message));
    release();
    const result = await running;
    assert.equal(result.state, 'committed', JSON.stringify(result));
    const after = await recoverer.recover(); // now free: nothing left to resolve
    assert.deepEqual(after.operations, []);
    const history = worker.history(result.operationId).map((row) => row.state);
    assert.ok(!history.includes('rebasing') && !history.includes('noop'), history.join(' → '));
    const final = (await worker.status()).operations.find((op) => op.operation_id === result.operationId);
    assert.ok(COMMITTED.includes(final.state), final.state);
    assert.ok(Object.values((await live(store)).cr.entries).some((entry) => entry.page_id === 'help'));
  } finally {
    worker.close();
    recoverer.close();
  }
});

test('a second writer waits for the lease and then runs (no error within its wait)', async () => {
  const { ws, store, publisher: first } = await setup();
  await writeContent(ws, 'help.md', helpPage('Version two.'));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let reached;
  const atCas = new Promise((resolve) => (reached = resolve));
  const holder = await open(ws, store, { dbPath: dbIn(ws), hooks: { beforeCas: async () => { reached(); await gate; } } });
  try {
    const running = holder.publish({ pages: ['help'], requestedBy: 'one' });
    await atCas;
    const waiting = first.unpublish({ pages: ['help'], requestedBy: 'two' });
    await sleep(200);
    release();
    assert.equal((await running).state, 'committed');
    const second = await waiting;
    assert.equal(second.state, 'committed', JSON.stringify(second));
    assert.ok(!Object.values((await live(store)).cr.entries).some((entry) => entry.page_id === 'help'), 'the waiting unpublish ran after the publish');
  } finally {
    holder.close();
    first.close();
  }
});

test('saveIntent refuses to move an operation out of a committed state', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-lease-db-'));
  const db = openDatabase(path.join(dir, 'state.sqlite'));
  try {
    const intent = { operation_id: 'op_x', kind: 'content_publish' };
    db.insertIntent(intent, 'requested', '2026-01-01T00:00:00Z');
    for (const state of ['prepared', 'commit_pending', 'committed', 'invalidation_pending']) db.saveIntent(intent, '2026-01-01T00:00:01Z', state);
    assert.throws(() => db.saveIntent(intent, '2026-01-01T00:00:02Z', 'rebasing'), /is invalidation_pending; it cannot move back to rebasing/);
    assert.throws(() => db.saveIntent({ ...intent, state: 'noop' }, '2026-01-01T00:00:02Z'), /cannot move back to noop/);
    assert.equal(db.loadIntent('op_x').state, 'invalidation_pending');
    db.saveIntent(intent, '2026-01-01T00:00:03Z', 'done');
  } finally {
    db.raw.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('opening a state database while another process writes it waits instead of failing', async () => {
  // Found by the real-process test under load: journal_mode was set before
  // busy_timeout, so a second process opening the database during another's
  // exclusive write got "database is locked" at once.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-lease-busy-'));
  const file = path.join(dir, 'state.sqlite');
  const holder = new DatabaseSync(file);
  try {
    holder.exec('CREATE TABLE t (x)');
    holder.exec('BEGIN EXCLUSIVE');
    holder.exec('INSERT INTO t VALUES (1)');
    setTimeout(() => holder.exec('COMMIT'), 300);
    const { Worker } = await import('node:worker_threads');
    const modules = { publish: new URL('../../dist/publish/db.js', import.meta.url).href, branches: new URL('../../dist/branches/db.js', import.meta.url).href };
    const outcome = await new Promise((resolve, reject) => {
      const worker = new Worker(
        `const { openDatabase } = await import(${JSON.stringify(modules.publish)});
         const { openBranchDatabase } = await import(${JSON.stringify(modules.branches)});
         const { parentPort } = await import('node:worker_threads');
         try { openDatabase(${JSON.stringify(file)}).raw.close(); openBranchDatabase(${JSON.stringify(file)}).close(); parentPort.postMessage('opened'); }
         catch (error) { parentPort.postMessage(\`failed: \${error.message}\`); }`,
        { eval: true, type: 'module' },
      );
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    assert.equal(outcome, 'opened');
  } finally {
    holder.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a done branch selection never changes state again', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-lease-branch-db-'));
  const db = openBranchDatabase(path.join(dir, 'state.sqlite'));
  try {
    const intent = { operation_id: 'op_b', kind: 'select', branch: 'main', label: 'main', state: 'requested' };
    db.insert(intent, '2026-01-01T00:00:00Z');
    db.transition(intent, 'commit_pending', '2026-01-01T00:00:01Z');
    db.transition(intent, 'done', '2026-01-01T00:00:02Z');
    assert.throws(() => db.transition(intent, 'failed', '2026-01-01T00:00:03Z'), /is done; it cannot move to failed/);
    db.transition(intent, 'done', '2026-01-01T00:00:04Z', { message: 'committed; later superseded by another selection' });
    assert.equal(db.load('op_b').state, 'done');
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('state lease', () => {
  const fresh = async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-lease-lock-'));
    const file = path.join(dir, 'state.sqlite');
    const handles = [];
    const connect = () => {
      const db = new DatabaseSync(file);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
      handles.push(db);
      return db;
    };
    return { connect, cleanup: async () => { for (const db of handles) db.close(); await rm(dir, { recursive: true, force: true }); } };
  };

  test('is released after success and after an exception; nested calls reuse it; concurrent calls exclude each other', async () => {
    const { connect, cleanup } = await fresh();
    try {
      const a = createStateLock(connect(), { waitMs: 1000, pollMs: 5 });
      const b = createStateLock(connect(), { waitMs: 100, pollMs: 5 });
      assert.equal(await a.run('one', async () => a.run('nested', async () => 'ok')), 'ok');
      assert.equal(a.holder(), null, 'released after success');
      await assert.rejects(a.run('boom', async () => { throw new Error('boom'); }), /boom/);
      assert.equal(a.holder(), null, 'released after an exception');
      let inside = 0;
      let overlap = false;
      const job = () => a.run('job', async () => { inside++; if (inside > 1) overlap = true; await sleep(30); inside--; });
      await Promise.all([job(), job(), job()]);
      assert.equal(overlap, false, 'calls on one instance do not overlap');
      await a.run('hold', async () => {
        await assert.rejects(b.run('other', async () => {}), (error) => error.code === 'STATE_LOCKED' && /\(hold\)/.test(error.message));
      });
      assert.equal(await b.run('other', async () => 'free'), 'free');
    } finally {
      await cleanup();
    }
  });

  test('a lease of a dead process on this host is taken over; one on another host is not', async () => {
    const { connect, cleanup } = await fresh();
    try {
      const db = connect();
      const lock = createStateLock(db, { waitMs: 100, pollMs: 5 });
      db.prepare("INSERT INTO state_lock (id, owner, pid, host, command, acquired_at) VALUES (1, 'dead', 999999, ?, 'publish', '2026-01-01T00:00:00Z')").run(os.hostname());
      assert.equal(await lock.run('recover', async () => lock.holder().command), 'recover', 'stale lease taken over');
      db.prepare("INSERT INTO state_lock (id, owner, pid, host, command, acquired_at) VALUES (1, 'remote', 1, 'another-host.example', 'publish', '2026-01-01T00:00:00Z')").run();
      await assert.rejects(lock.run('recover', async () => {}), (error) => error.code === 'STATE_LOCKED' && /another-host\.example/.test(error.message));
    } finally {
      await cleanup();
    }
  });

  test('a lease whose pid now belongs to a process started at another time is stale (PID reuse)', async () => {
    const { connect, cleanup } = await fresh();
    try {
      const db = connect();
      const lock = createStateLock(db, { waitMs: 100, pollMs: 5, alive: () => true, startOf: () => 1_000_000 });
      const insert = (start) => db.prepare("INSERT OR REPLACE INTO state_lock (id, owner, pid, host, command, acquired_at, proc_start) VALUES (1, 'x', 4242, ?, 'publish', '2026-01-01T00:00:00Z', ?)").run(os.hostname(), start);
      insert(1_000_000); // same start time: the holder is that process, still running
      await assert.rejects(lock.run('recover', async () => {}), (error) => error.code === 'STATE_LOCKED');
      insert(5_000_000); // the pid was reused by a process started later
      assert.equal(await lock.run('recover', async () => 'ran'), 'ran');
    } finally {
      await cleanup();
    }
  });

  test('breakStateLock removes a lease from another host name, which is never taken over automatically', async () => {
    const { connect, cleanup } = await fresh();
    try {
      const db = connect();
      const lock = createStateLock(db, { waitMs: 50, pollMs: 5 });
      db.prepare("INSERT INTO state_lock (id, owner, pid, host, command, acquired_at) VALUES (1, 'gone', 1, 'old-host.example', 'publish', '2026-01-01T00:00:00Z')").run();
      await assert.rejects(lock.run('recover', async () => {}), (error) => error.code === 'STATE_LOCKED');
      assert.equal(breakStateLock(db).host, 'old-host.example');
      assert.equal(breakStateLock(db), null, 'nothing left');
      assert.equal(await lock.run('recover', async () => 'ran'), 'ran');
    } finally {
      await cleanup();
    }
  });
});

const reachable = await storeReachable();

describe('real processes on one state directory', { skip: reachable ? false : 'local SeaweedFS not reachable (pnpm store:up)' }, () => {
  const bucket = reviewBucket('lease');
  const storeConfig = { endpoint: ENDPOINT, bucket, region: 'us-east-1', accessKeyId: 'foliwake-local-access', secretAccessKey: 'foliwake-local-secret-not-for-production' };
  let ws;
  let dbPath;
  let signals;
  const children = [];

  after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    await dropBucket(bucket);
    if (signals) await rm(signals, { recursive: true, force: true });
  });

  function child(mode, extra = {}) {
    const proc = spawn(process.execPath, [CHILD, mode, JSON.stringify({ store: storeConfig, dbPath, ws, ...extra })], { env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    children.push(proc);
    let out = '';
    proc.stdout.on('data', (chunk) => (out += chunk));
    proc.stderr.on('data', (chunk) => (out += chunk));
    const done = new Promise((resolve) => proc.on('exit', (code, signal) => resolve({ code, signal, out, json: (() => { try { return JSON.parse(out.trim().split('\n').at(-1)); } catch { return null; } })() })));
    return { proc, done };
  }

  async function freshSite() {
    ws = await makeWorkspace();
    dbPath = dbIn(ws);
    signals = await mkdtemp(path.join(os.tmpdir(), 'foliwake-lease-signals-'));
    const store = createS3Store(storeConfig);
    await ensureBucket(store);
    const publisher = await createPublisher({ store, dbPath, cwd: ws, settleDelayMs: 20 });
    if (!(await live(store).catch(() => null))) assert.equal((await publisher.init({})).state, 'committed');
    publisher.close();
    await writeContent(ws, 'help.md', helpPage(`Process edit ${Date.now()}.`));
    return store;
  }

  test('`recover` in another process waits while `publish` holds the lease, then finds nothing to undo', async () => {
    const store = await freshSite();
    const atCas = path.join(signals, 'at-cas-1');
    const go = path.join(signals, 'go-1');
    const publish = child('publish', { atCas, go });
    await until(() => exists(atCas));
    const impatient = await child('recover', { lockWaitMs: 300 }).done;
    assert.equal(impatient.json?.ok, false, impatient.out);
    assert.equal(impatient.json.code, 'STATE_LOCKED', impatient.out);
    const patient = child('recover', { lockWaitMs: 20000 });
    await sleep(300);
    assert.equal(patient.proc.exitCode, null, 'the patient recover is still waiting for the lease');
    await writeFile(go, '1');
    const published = await publish.done;
    assert.equal(published.json?.result?.state, 'committed', published.out);
    const recovered = await patient.done;
    assert.equal(recovered.json?.ok, true, recovered.out);
    assert.deepEqual(recovered.json.result.operations, [], 'nothing left to resolve: the publish committed itself');
    const { cr } = await live(store);
    assert.match(JSON.stringify(cr.entries), /help/);
    const db = openDatabase(dbPath);
    try {
      const history = db.history(published.json.result.operationId).map((row) => row.state);
      assert.ok(!history.includes('rebasing') && !history.includes('noop'), history.join(' → '));
      assert.equal(new DatabaseSync(dbPath).prepare('SELECT COUNT(*) AS n FROM state_lock').get().n, 0, 'lease released');
    } finally {
      db.raw.close();
    }
  });

  test('a publisher killed with SIGKILL in commit_pending leaves a stale lease; `recover` takes it over and resolves the operation', async () => {
    const store = await freshSite();
    const before = await live(store);
    const atCas = path.join(signals, 'at-cas-2');
    const publish = child('publish', { atCas, go: path.join(signals, 'never') });
    await until(() => exists(atCas));
    publish.proc.kill('SIGKILL');
    const killed = await publish.done;
    assert.equal(killed.signal, 'SIGKILL');
    const stale = new DatabaseSync(dbPath);
    const holder = stale.prepare('SELECT pid, command FROM state_lock').get();
    stale.close();
    assert.equal(holder?.pid, publish.proc.pid, 'the killed process still owns the lease row');

    const recovered = await child('recover', { lockWaitMs: 2000 }).done;
    assert.equal(recovered.json?.ok, true, recovered.out);
    const op = recovered.json.result.operations.find((o) => o.kind === 'content_publish');
    // The CAS was never sent: recovery proves it did not apply and resends it
    // once (contract §6.6), so the operation commits exactly once.
    assert.equal(op?.state, 'committed', JSON.stringify(recovered.json.result));
    const after = await live(store);
    assert.equal(after.ref.generation, before.ref.generation + 1, 'exactly one new generation');
    const check = new DatabaseSync(dbPath);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM state_lock').get().n, 0, 'lease released after recovery');
    check.close();
  });

  test('the CLI reports STATE_LOCKED for a lease from another host name, and `recover --break-lock` clears it', async () => {
    const cliBucket = reviewBucket('lease-cli');
    ws = await makeWorkspace();
    const { file, config } = await writeSiteConfig(ws, { bucket: cliBucket, endpoint: ENDPOINT });
    const env = { FOLIWAKE_CONFIG: file, FOLIWAKE_LOCK_WAIT_MS: '200', FOLIWAKE_SETTLE_DELAY_MS: '20' };
    try {
      const init = await cli(['code', 'prepare'], { cwd: ws, env });
      assert.equal(init.code, 0, init.stdout + init.stderr);
      const db = new DatabaseSync(config.dbPath);
      db.prepare("INSERT OR REPLACE INTO state_lock (id, owner, pid, host, command, acquired_at) VALUES (1, 'gone', 1, 'old-host.example', 'publish', '2026-01-01T00:00:00Z')").run();
      db.close();
      const blocked = await cli(['operation', 'recover'], { cwd: ws, env });
      assert.notEqual(blocked.code, 0);
      assert.match(blocked.stderr.replace(/\s+›\s+/g, ' '), /STATE_LOCKED: Another command holds this state directory: pid 1 on old-host\.example/);
      const broken = await cli(['operation', 'recover', '--break-lock'], { cwd: ws, env });
      assert.equal(broken.code, 0, broken.stdout + broken.stderr);
      assert.match(broken.stdout, /Removed the state lock of pid 1 on old-host\.example/);
      assert.match(broken.stdout, /Recovered\./);
    } finally {
      await dropBucket(cliBucket);
    }
  });
});

