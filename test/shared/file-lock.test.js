// The writers' lock (src/shared/file-lock.ts): an operating-system lock that no
// one expires or breaks while its holder lives, and that ends with its holder.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { FileLockBusy, withFileLock } from '../../dist/shared/file-lock.js';

const MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/shared/file-lock.js');
let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-file-lock-'));
});
after(() => rm(dir, { recursive: true, force: true }));

/** A process that takes the lock, says so, and holds it `holdMs` (or until killed). */
function holder(lock, holdMs) {
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `const { withFileLock } = await import(${JSON.stringify(MODULE)}); await withFileLock(process.argv[1], async () => { process.stdout.write('held\\n'); await new Promise((r) => setTimeout(r, Number(process.argv[2]))); });`, lock, String(holdMs)]);
  const held = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => String(chunk).includes('held') && resolve());
    child.on('exit', (code) => reject(new Error(`holder exited ${code} before holding`)));
  });
  return { child, held, exited: new Promise((resolve) => child.on('exit', resolve)) };
}

test('a live holder in another process is waited for, never broken; the waiter gets the lock after it', async () => {
  const lock = path.join(dir, 'a.lock');
  const other = holder(lock, 1500);
  await other.held;
  await assert.rejects(withFileLock(lock, async () => 'no', { waitMs: 300 }), FileLockBusy);
  const started = Date.now();
  assert.equal(await withFileLock(lock, async () => 'mine', { waitMs: 10_000 }), 'mine');
  assert.ok(Date.now() - started >= 500, 'it waited for the holder');
  await other.exited;
});

test('a holder killed while holding releases the lock at once', async () => {
  const lock = path.join(dir, 'b.lock');
  const other = holder(lock, 60_000);
  await other.held;
  other.child.kill('SIGKILL');
  await other.exited;
  assert.equal(await withFileLock(lock, async () => 'free', { waitMs: 500 }), 'free');
});

test('writers in one process take turns', async () => {
  const lock = path.join(dir, 'c.lock');
  let inside = 0;
  let most = 0;
  await Promise.all(Array.from({ length: 6 }, () => withFileLock(lock, async () => {
    inside += 1;
    most = Math.max(most, inside);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inside -= 1;
  })));
  assert.equal(most, 1);
});
