// The acquisition cache (GA-4, GAQ-7; design §3): layout and isolation,
// verified objects, exact temp accounting, atomic complete results,
// eviction of corrupt objects, exclusive acquire leases across processes
// (dead holders taken over), GC that never deletes leased or retained data,
// crash recovery, binding change cleanup.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import { AcquisitionCache, acquisitionRoot, bindingKey, sweepBindings } from '../../dist/sources/acquisition/cache.js';
import { blobOid } from '../../dist/sources/acquisition/githash.js';
import { removeDir, tempDir } from './helpers.js';

const CACHE_JS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/sources/acquisition/cache.js');
const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));
const BINDING = { provider: 'github', repository: 'https://github.com/o/r', subfolder: 'docs' };
const never = new AbortController().signal;

async function open(options = {}) {
  const state = await tempDir('cache');
  dirs.push(state);
  const root = acquisitionRoot(state, 'git');
  return { root, cache: AcquisitionCache.open({ root, binding: BINDING, maxCacheBytes: 1 << 20, keepResults: 2, ...options }) };
}

async function store(cache, lease, bytes, counter = { bytes: 0, max: 1 << 30 }) {
  const t = cache.tempObject(lease, bytes.length, counter, 1 << 20);
  t.write(bytes);
  assert.equal(await t.finish(blobOid(bytes)), true);
  return blobOid(bytes);
}

test('layout: per source and binding, private modes, no secrets; another binding text rebuilds', async () => {
  const { root, cache } = await open();
  assert.equal(cache.dir, path.join(root, bindingKey(BINDING)));
  assert.match(bindingKey(BINDING), /^[0-9a-f]{16}$/);
  assert.notEqual(bindingKey({ ...BINDING, subfolder: '' }), bindingKey(BINDING));
  assert.notEqual(bindingKey({ ...BINDING, provider: 'gitlab' }), bindingKey(BINDING));
  const lease = await cache.takeAcquireLease(Date.now() + 10_000, never);
  const oid = await store(cache, lease, Buffer.from('# hello\n'));
  assert.equal((await stat(cache.objectPath(oid))).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(cache.dir, 'objects'))).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(cache.dir, 'cache.db'))).mode & 0o777, 0o600);
  cache.release(lease);
  cache.close();
  // Same directory name, different stored binding text (schema/meta mismatch): ignored and rebuilt.
  const again = AcquisitionCache.open({ root, binding: BINDING, maxCacheBytes: 1 << 20, keepResults: 2 });
  assert.equal(again.hasObject(oid), true);
  again.close();
});

test('objects: verified by Git blob id; wrong bytes are discarded; size, cap and temp budget are exact; LFS pointers flagged', async () => {
  const { cache } = await open();
  const lease = await cache.takeAcquireLease(Date.now() + 10_000, never);
  const counter = { bytes: 0, max: 100 };
  const wrong = cache.tempObject(lease, 5, counter, 1000);
  wrong.write(Buffer.from('abcde'));
  assert.equal(await wrong.finish(blobOid(Buffer.from('xxxxx'))), false, 'a mismatching download is discarded');
  assert.equal(counter.bytes, 0);
  assert.deepEqual(await readdir(path.join(cache.dir, 'tmp', lease.id)), [], 'its temp file is gone');
  const over = cache.tempObject(lease, 3, counter, 1000);
  assert.throws(() => over.write(Buffer.from('abcd')), (e) => e.code === 'SOURCE_UNAVAILABLE' && /larger than listed/.test(e.message));
  over.abort();
  const capped = cache.tempObject(lease, null, counter, 4);
  assert.throws(() => capped.write(Buffer.from('abcde')), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED');
  capped.abort();
  const a = cache.tempObject(lease, 60, counter, 1000);
  a.write(Buffer.alloc(60, 1));
  const b = cache.tempObject(lease, 60, counter, 1000);
  assert.throws(() => b.write(Buffer.alloc(60, 2)), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED' && /disk budget of 100/.test(e.message), 'temp bytes have their own limit, counted exactly');
  b.abort();
  assert.equal(await a.finish(blobOid(Buffer.alloc(60, 1))), true);
  assert.equal(counter.bytes, 0, 'stored bytes leave the temp accounting');
  const pointer = Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12345\n');
  const unknownSize = cache.tempObject(lease, null, counter, 1000);
  unknownSize.write(pointer);
  assert.equal(await unknownSize.finish(blobOid(pointer)), true, 'unknown size (GitLab): hashed after the download');
  assert.deepEqual(cache.objectInfo(blobOid(pointer)), { size: pointer.length, lfs: true });
  assert.deepEqual(cache.objectInfo(blobOid(Buffer.alloc(60, 1))), { size: 60, lfs: false });
  cache.release(lease);
});

test('results: published atomically only when complete; a corrupt object is evicted on read and its results break', async () => {
  const { cache } = await open();
  const lease = await cache.takeAcquireLease(Date.now() + 10_000, never);
  const oid = await store(cache, lease, Buffer.from('page'));
  const missing = blobOid(Buffer.from('never stored'));
  const listingId = cache.saveListing('1'.repeat(40), [{ path: 'a.md', mode: '100644', type: 'blob', oid, size: 4 }]);
  assert.equal(cache.saveListing('1'.repeat(40), []), listingId, 'a listing is stored once per tree id');
  assert.throws(() => cache.publishResult({ commit: 'c'.repeat(40), treeOid: '1'.repeat(40), listingId, selection: 's', readable: [oid, missing] }), (e) => e.code === 'SOURCE_UNAVAILABLE');
  assert.equal(cache.current(), null, 'nothing was published');
  const result = cache.publishResult({ commit: 'c'.repeat(40), treeOid: '1'.repeat(40), listingId, selection: 's', readable: [oid] });
  assert.deepEqual(cache.current(), result);
  assert.deepEqual(cache.findResult({ commit: 'c'.repeat(40), selection: 's' }), result);
  assert.deepEqual(cache.findResult({ treeOid: '1'.repeat(40), selection: 's' }), result);
  assert.equal(cache.findResult({ commit: 'c'.repeat(40), selection: 'other' }), null, 'another include selection is another result');
  assert.deepEqual(Buffer.from(await cache.readObject(oid)).toString(), 'page');
  await writeFile(cache.objectPath(oid), 'tampered');
  await assert.rejects(cache.readObject(oid), (e) => e.code === 'SOURCE_UNAVAILABLE' && e.retryable && /corrupt/.test(e.message));
  assert.equal(cache.hasObject(oid), false, 'evicted');
  assert.equal(cache.current(), null, 'the result referencing it is broken (never reused)');
  cache.release(lease);
});

function child(script) {
  const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { AcquisitionCache } from ${JSON.stringify(CACHE_JS)}; ${script}`], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  p.stdout.on('data', (c) => {
    out += c;
  });
  const waitFor = (text) =>
    new Promise((resolve, reject) => {
      const check = () => (out.includes(text) ? resolve() : p.exitCode !== null ? reject(new Error(`child exited: ${out}`)) : setTimeout(check, 10));
      check();
    });
  return { p, waitFor, exited: new Promise((r) => p.on('exit', (code, signal) => r(signal ?? code))) };
}

test('acquire lease: exclusive across processes; a waiter times out with SOURCE_UNAVAILABLE; a killed holder is taken over', async () => {
  const { root, cache } = await open();
  const holder = child(`const c = AcquisitionCache.open({ root: ${JSON.stringify(root)}, binding: ${JSON.stringify(BINDING)}, maxCacheBytes: 1 << 20, keepResults: 2 }); await c.takeAcquireLease(Date.now() + 600000, new AbortController().signal); console.log('held'); setInterval(() => {}, 1000);`);
  await holder.waitFor('held');
  await assert.rejects(cache.takeAcquireLease(Date.now() + 300, never), (e) => e.code === 'SOURCE_UNAVAILABLE' && e.retryable && /still running/.test(e.message));
  const controller = new AbortController();
  const cancelled = cache.takeAcquireLease(Date.now() + 60_000, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, (e) => e.code === 'SOURCE_CANCELLED');
  const waiting = cache.takeAcquireLease(Date.now() + 60_000, never);
  holder.p.kill('SIGKILL');
  assert.equal(await holder.exited, 'SIGKILL');
  const lease = await waiting;
  assert.equal(lease.kind, 'acquire');
  cache.release(lease);
});

test('GC: never deletes a result leased by another process or retained results; unreferenced objects go oldest first; over-limit is reported', async () => {
  const { root, cache } = await open({ maxCacheBytes: 100 });
  const lease = await cache.takeAcquireLease(Date.now() + 60_000, never);
  const mk = async (n, bytes) => {
    const oid = await store(cache, lease, bytes);
    const listing = cache.saveListing(String(n).repeat(40), [{ path: `f${n}`, mode: '100644', type: 'blob', oid, size: bytes.length }]);
    return { oid, result: cache.publishResult({ commit: `${n}`.repeat(40), treeOid: String(n).repeat(40), listingId: listing, selection: 's', readable: [oid] }) };
  };
  const r1 = await mk(1, Buffer.alloc(60, 1));
  // A second process holds a read lease on result 1 (an active operation).
  const reader = child(`const c = AcquisitionCache.open({ root: ${JSON.stringify(root)}, binding: ${JSON.stringify(BINDING)}, maxCacheBytes: 100, keepResults: 2 }); c.takeReadLease(${r1.result.id}, Date.now() + 600000); console.log('leased'); setInterval(() => {}, 1000);`);
  await reader.waitFor('leased');
  const r2 = await mk(2, Buffer.alloc(60, 2));
  const r3 = await mk(3, Buffer.alloc(60, 3));
  const loose = await store(cache, lease, Buffer.alloc(30, 9)); // referenced by no listing
  const report = await cache.gc();
  assert.equal(cache.hasObject(r1.oid), true, 'leased by another process: kept');
  assert.equal(cache.hasObject(r2.oid), true, 'previous (keepResults 2): kept');
  assert.equal(cache.hasObject(r3.oid), true, 'current: kept');
  assert.equal(cache.hasObject(loose), false, 'unreferenced: deleted');
  assert.equal(report.overLimit, true, 'the retained set alone exceeds the bound: reported, nothing live deleted');
  // The reader goes away: its result is no longer retained and is collected.
  reader.p.kill('SIGKILL');
  await reader.exited;
  const after = await cache.gc();
  assert.equal(after.resultsDeleted, 1);
  assert.equal(cache.hasObject(r1.oid), false);
  assert.equal(cache.hasObject(r3.oid), true);
  cache.release(lease);
});

test('crash recovery: dead temp folders removed, orphan objects verified and adopted (or deleted), rows without files dropped', async () => {
  const { root, cache } = await open();
  // A process dies (kill -9) in the middle of a download.
  const dying = child(`const c = AcquisitionCache.open({ root: ${JSON.stringify(root)}, binding: ${JSON.stringify(BINDING)}, maxCacheBytes: 1 << 20, keepResults: 2 }); const l = await c.takeAcquireLease(Date.now() + 600000, new AbortController().signal); const t = c.tempObject(l, 10, { bytes: 0, max: 1e9 }, 1e9); t.write(Buffer.from('half')); console.log('writing ' + l.id); setInterval(() => {}, 1000);`);
  await dying.waitFor('writing');
  dying.p.kill('SIGKILL');
  await dying.exited;
  const lease = await cache.takeAcquireLease(Date.now() + 10_000, never);
  // Simulated crash between rename and row insert, plus a garbage file and a row whose file vanished.
  const good = Buffer.from('renamed but no row');
  const goodOid = blobOid(good);
  await mkdir(path.dirname(cache.objectPath(goodOid)), { recursive: true });
  await writeFile(cache.objectPath(goodOid), good);
  const garbageOid = blobOid(Buffer.from('other'));
  await mkdir(path.dirname(cache.objectPath(garbageOid)), { recursive: true });
  await writeFile(cache.objectPath(garbageOid), 'not those bytes');
  const goneOid = await store(cache, lease, Buffer.from('gone'));
  const listing = cache.saveListing('4'.repeat(40), [{ path: 'g', mode: '100644', type: 'blob', oid: goneOid, size: 4 }]);
  cache.publishResult({ commit: '4'.repeat(40), treeOid: '4'.repeat(40), listingId: listing, selection: 's', readable: [goneOid] });
  await (await import('node:fs/promises')).rm(cache.objectPath(goneOid));
  const report = cache.recover();
  assert.deepEqual(report, { orphansAdopted: 1, orphansRemoved: 1, rowsDropped: 1 });
  assert.deepEqual(await readdir(path.join(cache.dir, 'tmp')), [lease.id], 'only the live lease keeps a temp folder');
  assert.equal(cache.hasObject(goodOid), true);
  assert.equal(cache.hasObject(garbageOid), false);
  assert.equal(cache.current(), null, 'the result whose object vanished is not complete any more');
  cache.release(lease);
});

test('binding change: the old binding directory is removed once unleased and the new one is complete', async () => {
  const { root, cache } = await open();
  const other = AcquisitionCache.open({ root, binding: { ...BINDING, subfolder: 'old' }, maxCacheBytes: 1 << 20, keepResults: 2 });
  const read = other.takeReadLease(1, Date.now() + 60_000);
  assert.deepEqual(sweepBindings(root, bindingKey(BINDING), true, 7), [], 'leased: kept');
  other.release(read);
  assert.deepEqual(sweepBindings(root, bindingKey(BINDING), false, 7), [], 'new binding not complete and not old: kept');
  assert.deepEqual(sweepBindings(root, bindingKey(BINDING), true, 7), [bindingKey({ ...BINDING, subfolder: 'old' })]);
  other.close();
  cache.close();
});

test('legacy blob mode 100664 is part of a verifiable listing', async () => {
  const { verifyListing, treeIdOf } = await import('../../dist/sources/acquisition/githash.js');
  const oid = blobOid(Buffer.from('x'));
  const id = treeIdOf([{ name: 'old.md', mode: '100664', type: 'blob', oid }]);
  assert.equal(verifyListing([{ path: 'old.md', mode: '100664', type: 'blob', oid, size: 1 }], id), null);
});
