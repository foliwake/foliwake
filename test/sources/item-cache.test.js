// The engine-owned item cache (SessionContext.openItemCache, src/sources/item-cache.ts): verified
// reads, atomic bounded writes with eviction, secret refusal, namespaces per scope, and the
// session context offering it only to a sync with a state directory.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { itemCacheRoot, namespaceOf, openItemCache } from '../../dist/sources/item-cache.js';
import { SecretSet } from '../../dist/sources/secrets.js';
import { itemCacheScope, sessionContext } from '../../dist/sources/session-context.js';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-item-cache-'));
after(() => rmSync(stateDir, { recursive: true, force: true }));

let n = 0;
const versions = { packageVersion: '1.0.0', normalizationVersion: 'p/1' };
const scopeOf = (extra = {}) => ({ stateDir, sourceId: `s${(n += 1)}`, plugin: 'p', ...versions, configDigest: 'cfg', access: 'ac_1', ...extra });
const never = () => false;
const bytes = (text) => new TextEncoder().encode(text);
const sha256Of = async (data) => (await import('node:crypto')).createHash('sha256').update(data).digest('hex');
const dirOf = (scope, version = 'v1') => path.join(itemCacheRoot(stateDir, scope.sourceId), namespaceOf(scope, version));

describe('item cache', () => {
  test('put then get: the bytes, their SHA-256 and the metadata; a wrong expected SHA-256 is a miss', async () => {
    const cache = openItemCache(scopeOf(), 'v1', never);
    assert.equal(await cache.get('file1'), null);
    assert.equal(await cache.put('file1', bytes('hello'), { md5: 'x', size: 5, rev: null }), true);
    const hit = await cache.get('file1', await sha256Of('hello'));
    assert.equal(new TextDecoder().decode(hit.bytes), 'hello');
    assert.equal(hit.sha256, await sha256Of('hello'));
    assert.deepEqual(hit.meta, { md5: 'x', size: 5, rev: null });
    assert.equal(await cache.get('file1', '0'.repeat(64)), null);
    assert.equal(await cache.put('file1', bytes('world'), {}), true, 'replaced');
    assert.equal(new TextDecoder().decode((await cache.get('file1')).bytes), 'world');
  });

  test('a corrupt entry (bytes, header or truncation) is removed and reported absent', async () => {
    const scope = scopeOf();
    const cache = openItemCache(scope, 'v1', never);
    const flipped = (raw) => ((raw[raw.length - 1] ^= 1), raw);
    const otherHeader = (raw) => Buffer.concat([Buffer.from('{"x":1}\n'), raw]);
    const truncated = (raw) => raw.subarray(0, raw.length - 2);
    for (const damage of [flipped, otherHeader, truncated]) {
      await cache.put('k', bytes('content'), {});
      const [file] = (await readdir(dirOf(scope))).filter((f) => f.endsWith('.entry'));
      const full = path.join(dirOf(scope), file);
      await writeFile(full, damage(await readFile(full)));
      assert.equal(await cache.get('k'), null);
      assert.deepEqual((await readdir(dirOf(scope))).filter((f) => f.endsWith('.entry')), []);
    }
  });

  test('refused: secrets of the session in bytes or metadata, oversized bytes or metadata; invalid keys and versions throw', async () => {
    const secrets = new SecretSet(['super-secret-value-1234']);
    const cache = openItemCache(scopeOf(), 'v1', (text) => secrets.leaks(text));
    assert.equal(await cache.put('a', bytes('text super-secret-value-1234 text'), {}), false);
    assert.equal(await cache.put('a', bytes('text'), { note: 'super-secret-value-1234' }), false);
    assert.equal(await cache.put('a', new Uint8Array((8 << 20) + 1), {}), false);
    assert.equal(await cache.put('a', bytes('x'), { big: 'y'.repeat(5000) }), false);
    assert.equal(await cache.put('a', bytes('x'), Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f${i}`, i]))), false);
    assert.equal(await cache.put('a', bytes('x'), { nested: {} }), false);
    assert.equal(await cache.get('a'), null);
    await assert.rejects(cache.get('../escape'), TypeError);
    await assert.rejects(cache.put('', bytes('x'), {}), TypeError);
    assert.throws(() => openItemCache(scopeOf(), 'Bad Version', never), TypeError);
  });

  test('bounded: the least recently used entries are evicted beyond the entry or byte bound', async () => {
    const scope = scopeOf();
    const cache = openItemCache(scope, 'v1', never, { maxBytes: 1 << 20, maxEntries: 3 });
    for (const key of ['a', 'b', 'c']) await cache.put(key, bytes(key), {});
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(await cache.get('a'), 'a is used again');
    await cache.put('d', bytes('d'), {});
    assert.equal(await cache.get('b'), null, 'b, the least recently used, is gone');
    for (const key of ['a', 'c', 'd']) assert.ok(await cache.get(key), key);
    const small = openItemCache(scopeOf(), 'v1', never, { maxBytes: 600, maxEntries: 100 });
    await small.put('x', new Uint8Array(400), {});
    await small.put('y', new Uint8Array(400), {});
    assert.equal(await small.get('x'), null);
    assert.ok(await small.get('y'));
  });

  test('bounded across handles: several handles on one namespace share its accounting, also with concurrent puts', async () => {
    const scope = scopeOf();
    const bounds = { maxBytes: 1 << 20, maxEntries: 2 };
    const a = openItemCache(scope, 'v1', never, bounds);
    const b = openItemCache(scope, 'v1', never, bounds);
    for (const [handle, key] of [[a, 'a1'], [b, 'b1'], [a, 'a2'], [b, 'b2'], [a, 'a3']]) await handle.put(key, bytes(key), {});
    const entries = async () => (await readdir(dirOf(scope))).filter((f) => f.endsWith('.entry')).length;
    assert.equal(await entries(), 2);
    const handles = Array.from({ length: 4 }, () => openItemCache(scope, 'v1', never, bounds));
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => handles[i % 4].put(`k${i}`, bytes(`value ${i}`), {})));
    assert.ok(results.every(Boolean));
    assert.equal(await entries(), 2);
    assert.deepEqual((await readdir(dirOf(scope))).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');
  });

  test('a handle opened after another process wrote recounts the namespace on disk', async () => {
    const scope = scopeOf();
    const bounds = { maxBytes: 1 << 20, maxEntries: 2 };
    await openItemCache(scope, 'v1', never, bounds).put('x', bytes('x'), {});
    // Another process's write: a valid entry file this process never accounted for.
    const [file] = (await readdir(dirOf(scope))).filter((f) => f.endsWith('.entry'));
    const raw = await readFile(path.join(dirOf(scope), file));
    for (const name of ['o1.entry', 'o2.entry']) await writeFile(path.join(dirOf(scope), name), raw);
    await openItemCache(scope, 'v1', never, bounds).put('y', bytes('y'), {});
    assert.equal((await readdir(dirOf(scope))).filter((f) => f.endsWith('.entry')).length, 2);
  });

  test('a namespace removed by another one keeps one accounting: its surviving and reopened handles stay within the bounds', async () => {
    const scope = scopeOf();
    const bounds = { maxBytes: 1 << 20, maxEntries: 1 };
    const survivor = openItemCache(scope, 'v1', never, bounds);
    await survivor.put('a', bytes('a'), {});
    await openItemCache(scope, 'v2', never, bounds).put('x', bytes('x'), {}); // removes the v1 namespace
    const entries = async () => (await readdir(dirOf(scope, 'v1'))).filter((f) => f.endsWith('.entry')).length;
    await openItemCache(scope, 'v1', never, bounds).put('c', bytes('c'), {}); // reopened (removes v2)
    await survivor.put('d', bytes('d'), {}); // the surviving handle, whose last write was before the removal
    assert.equal(await entries(), 1);
    await survivor.put('e', bytes('e'), {});
    await openItemCache(scope, 'v1', never, bounds).put('f', bytes('f'), {});
    assert.equal(await entries(), 1);
  });

  test('namespaces: another access principal, setting or rule version is another cache; the old ones are removed on write', async () => {
    const scope = scopeOf();
    const first = openItemCache(scope, 'v1', never);
    await first.put('k', bytes('one'), {});
    for (const other of [{ ...scope, access: 'ac_2' }, { ...scope, configDigest: 'cfg2' }, { ...scope, packageVersion: '1.0.1' }]) {
      assert.equal(await openItemCache(other, 'v1', never).get('k'), null);
    }
    assert.equal(await openItemCache(scope, 'v2', never).get('k'), null);
    const rotated = openItemCache({ ...scope, access: 'ac_2' }, 'v1', never);
    await rotated.put('k', bytes('two'), {});
    assert.deepEqual(await readdir(itemCacheRoot(stateDir, scope.sourceId)), [namespaceOf({ ...scope, access: 'ac_2' }, 'v1')]);
    assert.equal(await first.get('k'), null);
  });

  test('the session context offers openItemCache only with a state directory and a sync scope', () => {
    const base = {
      sourceId: 's', credentials: {}, credentialNames: [], httpsPorts: [], logger: { info() {}, warn() {} }, secrets: new SecretSet(),
      creating: () => true, repository: { get: () => null, set() {} },
    };
    const source = { id: 's', plugin: 'p' };
    const job = { configDigest: 'c', access: 'a' };
    const sync = itemCacheScope(stateDir, source, versions, job);
    assert.equal(typeof sessionContext({ ...base, itemCache: sync }).openItemCache, 'function');
    assert.equal(itemCacheScope(null, source, versions, job), null, 'a connection check has no state directory');
    assert.equal(itemCacheScope(stateDir, source, versions, null), null);
    assert.equal('openItemCache' in sessionContext({ ...base, itemCache: null }), false);
  });
});
