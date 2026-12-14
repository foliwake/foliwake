// The CLI's hash cache (file-layer §8.4, slice 4d): an unchanged file is not read again; an in-place edit with a
// restored mtime is read again (its ctime moved); a file touched in the instant it was hashed is read again (racy
// rule); `trust: false` (--verify) reads every file; before a publish an entry younger than its minimum age is not
// trusted. Files are made older than the racy margin by waiting, never by a moved clock.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { hashCacheTrusted, openHashCache } from '../../dist/files/local/hash-cache.js';

/** Longer than the racy margin (2 s plus the granularity of the file system). */
const SETTLE_MS = 2300;

let dir;
before(async () => (dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-hash-cache-'))));
after(() => rm(dir, { recursive: true, force: true }));

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function settledFile(name, bytes) {
  const file = path.join(dir, name);
  await writeFile(file, bytes);
  await sleep(SETTLE_MS);
  return file;
}

const cacheOf = (name, extra = {}) =>
  openHashCache({ indexFile: path.join(dir, `${name}.json`), trust: true, ...extra });

test('an unchanged file is read once; a second run from the saved index reads 0 bytes', async () => {
  const bytes = Buffer.alloc(300_000, 3);
  const file = await settledFile('same.bin', bytes);
  const first = await cacheOf('same');
  assert.deepEqual(await first.hash(file), { sha256: sha(bytes), size: bytes.length, read: true });
  assert.equal(first.bytesRead(), bytes.length);
  await first.save();
  const second = await cacheOf('same');
  assert.deepEqual(await second.hash(file), { sha256: sha(bytes), size: bytes.length, read: false });
  assert.equal(second.bytesRead(), 0);
});

test('an in-place edit of the same size with its mtime restored is detected (only ctime moved)', async () => {
  const bytes = Buffer.alloc(4096, 1);
  const file = path.join(dir, 'edit.bin');
  await writeFile(file, bytes);
  const whole = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000); // exactly representable, in the past
  await utimes(file, whole, whole);
  await sleep(SETTLE_MS);
  const cache = await cacheOf('edit');
  await cache.hash(file);
  await cache.save();
  const hashed = await stat(file, { bigint: true });
  const handle = await open(file, 'r+');
  await handle.write(Buffer.from('changed'), 0, 7, 100);
  await handle.close();
  await utimes(file, whole, whole);
  const edited = await stat(file, { bigint: true });
  assert.equal(edited.mtimeNs, hashed.mtimeNs, 'the mtime is restored exactly');
  assert.equal(edited.size, hashed.size);
  assert.equal(edited.ino, hashed.ino);
  assert.notEqual(edited.ctimeNs, hashed.ctimeNs, 'only the ctime tells the edit');
  await sleep(SETTLE_MS);
  const expected = Buffer.from(bytes);
  expected.write('changed', 100);
  const again = await cacheOf('edit');
  assert.deepEqual(await again.hash(file), { sha256: sha(expected), size: bytes.length, read: true });
});

test('a file hashed in the instant it was written is not trusted next time (racy rule)', async () => {
  const file = path.join(dir, 'racy.bin');
  await writeFile(file, Buffer.alloc(1000, 9));
  const cache = await cacheOf('racy');
  await cache.hash(file);
  await cache.save();
  const again = await cacheOf('racy');
  assert.equal((await again.hash(file)).read, true);
});

test('--verify trusts no entry and reads every file', async () => {
  const bytes = Buffer.alloc(2000, 5);
  const file = await settledFile('verify.bin', bytes);
  const cache = await cacheOf('verify');
  await cache.hash(file);
  await cache.save();
  const verify = await cacheOf('verify', { trust: hashCacheTrusted({}, true) });
  assert.equal((await verify.hash(file)).read, true);
  assert.equal(verify.bytesRead(), bytes.length);
});

test('an entry younger than the minimum age (before a publish) is not trusted', async () => {
  const file = await settledFile('young.bin', Buffer.alloc(100, 2));
  const cache = await cacheOf('young');
  await cache.hash(file);
  await cache.save();
  const publish = await cacheOf('young', { minAgeMs: 24 * 60 * 60 * 1000 });
  assert.equal((await publish.hash(file)).read, true);
  const push = await cacheOf('young');
  assert.equal((await push.hash(file)).read, false);
});

test('FOLIWAKE_HASH_CACHE and CI decide whether the cache is trusted', () => {
  assert.equal(hashCacheTrusted({}, false), true);
  assert.equal(hashCacheTrusted({ CI: 'true' }, false), false);
  assert.equal(hashCacheTrusted({ CI: 'true', FOLIWAKE_HASH_CACHE: 'on' }, false), true);
  assert.equal(hashCacheTrusted({ FOLIWAKE_HASH_CACHE: 'off' }, false), false);
  assert.equal(hashCacheTrusted({ FOLIWAKE_HASH_CACHE: 'on' }, true), false);
});
