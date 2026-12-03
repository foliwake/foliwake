// R3 P4 (plan D6, §4 P4): the filesystem store across processes. N processes racing create-only and
// If-Match (exactly one winner per round), two processes initialising the same empty root, a writer
// killed mid-transaction and mid-initialisation (no partial record or schema, lock released), and a
// lost response after a committed write resolved by a read, and opens beside a churning -journal sidecar.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { StoreError } from '@foliwake/versioned-repository/store';
import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'filesystem-child.mjs');
const N = 8; // processes per round
const ROUNDS = 3;

const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-fs-procs-'));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const freshRoot = () => path.join(base, `root-${++n}`);

/** Spawns the child; resolves its JSON lines as they arrive. */
function child(args) {
  const proc = spawn(process.execPath, ['--no-warnings', CHILD, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const waiters = [];
  let buffer = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = JSON.parse(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      lines.push(line);
      for (const w of waiters.splice(0)) w();
    }
  });
  proc.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
  /** The next JSON line that satisfies `match` (rejects after `ms`). */
  async function line(match = () => true, ms = 30_000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = lines.find(match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`child ${args[0]} gave no matching line; stdout ${JSON.stringify(lines)} stderr ${stderr}`);
      await new Promise((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 200);
      });
    }
  }
  const go = () => proc.stdin.end('g');
  return { proc, line, go, exited };
}

test(`${N} processes racing create-only: exactly one created per round`, { timeout: 120_000 }, async () => {
  const root = freshRoot();
  createFilesystemStore({ root }).close();
  for (let round = 1; round <= ROUNDS; round += 1) {
    const key = `race/create-${round}`;
    const children = Array.from({ length: N }, () => child(['create', root, key]));
    await Promise.all(children.map((c) => c.line((l) => l.opened)));
    for (const c of children) c.go();
    const results = await Promise.all(children.map((c) => c.line((l) => 'status' in l || 'error' in l)));
    await Promise.all(children.map((c) => c.exited));
    assert.deepEqual(results.filter((r) => r.error), [], 'no process failed');
    const winners = results.filter((r) => r.status === 'created');
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 'exists').length, N - 1);
    const store = createFilesystemStore({ root });
    const got = await store.get(key);
    assert.equal(got.body.toString(), `by ${winners[0].pid}`);
    assert.equal(got.token, winners[0].token);
    store.close();
  }
});

test(`${N} processes racing If-Match on one token: exactly one ok per round`, { timeout: 120_000 }, async () => {
  const root = freshRoot();
  const store = createFilesystemStore({ root });
  let { token } = await store.putCreateOnly('race/ref', Buffer.from('base'));
  for (let round = 1; round <= ROUNDS; round += 1) {
    const children = Array.from({ length: N }, () => child(['cas', root, 'race/ref', token]));
    await Promise.all(children.map((c) => c.line((l) => l.opened)));
    for (const c of children) c.go();
    const results = await Promise.all(children.map((c) => c.line((l) => 'status' in l || 'error' in l)));
    await Promise.all(children.map((c) => c.exited));
    assert.deepEqual(results.filter((r) => r.error), [], 'no process failed');
    const winners = results.filter((r) => r.status === 'ok');
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === 'precondition_failed').length, N - 1);
    const got = await store.get('race/ref');
    assert.equal(got.body.toString(), `by ${winners[0].pid}`);
    assert.equal(got.token, winners[0].token);
    token = got.token;
  }
  store.close();
});

test('two processes initialising the same empty root both succeed; exactly one creates the schema', { timeout: 60_000 }, async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const root = freshRoot();
    mkdirSync(root, { mode: 0o700 }); // empty: no database yet
    const children = [child(['open', root]), child(['open', root])];
    for (const c of children) c.go();
    const results = await Promise.all(children.map((c) => c.line((l) => 'rootId' in l || 'error' in l)));
    await Promise.all(children.map((c) => c.exited));
    assert.deepEqual(results.filter((r) => r.error), [], JSON.stringify(results));
    assert.equal(results.filter((r) => r.createdSchema).length, 1, JSON.stringify(results));
    assert.equal(results[0].rootId, results[1].rootId, 'one store');
    assert.deepEqual(results.map((r) => r.wrote), ['created', 'created']);
  }
});

// Flake of 2026-11 ("…-journal has 0 links"): a sidecar SQLite removes between the lookup and the stat can
// show nlink 0 on APFS. That is a removed file, not a hard link: opens beside a churning sidecar never fail.
test('opening while another process creates and removes the -journal sidecar never fails', { timeout: 60_000 }, async () => {
  const root = freshRoot();
  createFilesystemStore({ root }).close();
  const churner = child(['churn-sidecar', root]);
  await churner.line((l) => l.ready);
  const failures = [];
  let opens = 0;
  try {
    for (const end = Date.now() + 3_000; Date.now() < end; opens += 1) {
      try {
        createFilesystemStore({ root }).close();
      } catch (error) {
        failures.push(`${error.problem ?? error.kind ?? error.name}: ${error.message}`);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    churner.proc.kill('SIGKILL');
    await churner.exited;
  }
  assert.deepEqual(failures.slice(0, 5), [], `${failures.length} of ${opens} opens failed`);
  assert.ok(opens > 0);
});

test('a writer killed mid-transaction leaves no partial record and releases the lock', { timeout: 60_000 }, async () => {
  const root = freshRoot();
  createFilesystemStore({ root }).close();
  const writer = child(['hang-write', root, 'crash/key']);
  await writer.line((l) => l.ready);
  // While the killed writer held the lock, a second writer fails fast as unavailable.
  const blocked = createFilesystemStore({ root, busyTimeoutMs: 50 });
  await assert.rejects(blocked.putCreateOnly('crash/other', Buffer.from('x')), (error) => error instanceof StoreError && error.kind === 'unavailable');
  blocked.close();
  writer.proc.kill('SIGKILL');
  assert.equal((await writer.exited).signal, 'SIGKILL');
  const store = createFilesystemStore({ root, busyTimeoutMs: 1000 });
  assert.deepEqual(await store.get('crash/key'), { status: 'missing' }, 'no partial record');
  assert.equal((await store.putCreateOnly('crash/key', Buffer.from('after')))?.status, 'created', 'the lock was released');
  store.close();
});

test('a process killed mid-initialisation leaves no schema; the next open initialises', { timeout: 60_000 }, async () => {
  const root = freshRoot();
  const initialiser = child(['hang-init', root]);
  await initialiser.line((l) => l.ready);
  initialiser.proc.kill('SIGKILL');
  assert.equal((await initialiser.exited).signal, 'SIGKILL');
  const raw = new DatabaseSync(path.join(root, DATABASE_FILE), { readOnly: true });
  try {
    assert.deepEqual(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(), [], 'the interrupted schema was rolled back');
  } finally {
    raw.close();
  }
  const store = createFilesystemStore({ root, busyTimeoutMs: 1000 });
  assert.equal(store.createdSchema, true, 'treated as uninitialised and initialised now');
  assert.equal((await store.putCreateOnly('k', Buffer.from('v'))).status, 'created');
  store.close();
});

test('an injected lost response after a committed write is ambiguous and resolved by a read from another process', { timeout: 60_000 }, async () => {
  const root = freshRoot();
  const store = createFilesystemStore({ root, faults: [{ op: 'putCreateOnly', key: 'lost/key', when: 'after' }] });
  await assert.rejects(store.putCreateOnly('lost/key', Buffer.from('mine')), (error) => error instanceof StoreError && error.kind === 'ambiguous');
  // Resolution: read the key. Another process sees the committed write too.
  const reader = child(['create', root, 'lost/key']);
  await reader.line((l) => l.opened);
  reader.go();
  assert.equal((await reader.line((l) => 'status' in l)).status, 'exists');
  await reader.exited;
  assert.equal((await store.get('lost/key')).body.toString(), 'mine');
  store.close();
});
