// SiteHistory reads through the package's raw reader. Per row of the reader
// matrix ("SiteHistory"), the new SiteHistory returns or throws
// exactly what the old one did, with the same store requests per call, across two consecutive
// operations and with malformed records.
//
// The old SiteHistory is the frozen build named by FOLIWAKE_OLD_ENGINE (a built checkout of 9084a08,
// whose src/history/chain.ts equals the pre-P5 main). Without it the old/new comparison is reported
// as SKIPPED; the expectations below run either way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import * as current from '../../dist/history/chain.js';
import { StoreError as CurrentStoreError } from '../../dist/store/errors.js';

const OLD = process.env.FOLIWAKE_OLD_ENGINE ? path.resolve(process.env.FOLIWAKE_OLD_ENGINE) : null;
const oldSkip = !OLD
  ? 'FOLIWAKE_OLD_ENGINE is not set (a built checkout of the old engine); SKIPPED, not passed'
  : !existsSync(path.join(OLD, 'dist', 'history', 'chain.js'))
    ? `FOLIWAKE_OLD_ENGINE=${OLD} has no built dist/; SKIPPED, not passed`
    : false;

const SITE = 'hist';
const id = (n) => `sr_${n.toString(16).padStart(32, '0')}`;
const at = (n) => new Date(Date.parse('2026-01-01T00:00:00Z') + n * 60_000).toISOString();
const json = (value) => ({ status: 'ok', body: Buffer.from(JSON.stringify(value)), token: '"t"', contentType: 'application/json' });
const raw = (text) => ({ status: 'ok', body: Buffer.from(text), token: '"t"', contentType: 'application/json' });
const record = (k, overrides = {}) =>
  json({ site: SITE, parent: k > 1 ? id(k - 1) : null, content_release: 'cr_a', code_release: 'cd_a', created_at: at(k), operation: { kind: 'content_publish', id: `op_${k}`, pages: [] }, ...overrides });

/** A chain of `n` releases plus per-key overrides: a response object, 'missing', or { throw: kind }. */
function objects(n, overrides = {}) {
  const map = { 'refs/live.json': json({ site_release: id(n), generation: n, committed_at: at(n) }) };
  for (let k = 1; k <= n; k += 1) map[`site-releases/${id(k)}.json`] = record(k);
  return { ...map, ...overrides };
}

/** A store over `map`, throwing errors of `StoreErrorClass`, counting GETs per key. */
function storeOver(map, StoreErrorClass) {
  const reads = [];
  return {
    reads,
    store: {
      async get(key) {
        reads.push(key);
        const value = Object.hasOwn(map, key) ? map[key] : 'missing';
        if (value === 'missing') return { status: 'missing' };
        if (value && value.throw) throw new StoreErrorClass(value.throw, `injected ${value.throw}`);
        if (value && value.throwPlain) throw new TypeError(value.throwPlain); // not a StoreError: passes through
        return { ...value, body: Buffer.from(value.body) };
      },
    },
  };
}

/** Outcome of one call: the JSON-able result or the thrown error's identity. */
async function outcome(fn) {
  try {
    return { ok: JSON.parse(JSON.stringify((await fn()) ?? null)) };
  } catch (error) {
    return { throws: { name: error.name, problem: error.problem ?? null, message: error.message } };
  }
}

// Each scenario: objects in the store and a sequence of calls on ONE SiteHistory (the second
// `page` is the second consecutive operation on the same instance and its caches).
const SCENARIOS = {
  'no live ref (before the first publication)': { map: { }, calls: ['head', 'page', 'entry:1'] },
  'ref is not JSON': { map: objects(3, { 'refs/live.json': raw('{not json') }), calls: ['head', 'page'] },
  'ref is JSON null': { map: objects(3, { 'refs/live.json': raw('null') }), calls: ['head', 'page'] },
  'ref is a JSON number': { map: objects(3, { 'refs/live.json': raw('42') }), calls: ['head'] },
  'ref names no valid site release': { map: objects(3, { 'refs/live.json': json({ site_release: 'nope' }) }), calls: ['head', 'page'] },
  'store fails on the ref (unavailable)': { map: objects(3, { 'refs/live.json': { throw: 'unavailable' } }), calls: ['head', 'page'] },
  'store fails on the ref (ambiguous)': { map: objects(3, { 'refs/live.json': { throw: 'ambiguous' } }), calls: ['head'] },
  'a healthy chain, two pages, then lookups': { map: objects(7), calls: ['page:3', 'page-next:3', 'entry:7', 'entry:2', 'isPublished:4', 'liveAt:5', 'record:6'] },
  'a record on the chain is missing': { map: objects(6, { [`site-releases/${id(3)}.json`]: 'missing' }), calls: ['page:10', 'entry:2', 'isPublished:2', 'page:10'] },
  'a record on the chain is not JSON': { map: objects(6, { [`site-releases/${id(4)}.json`]: raw('{"site":') }), calls: ['page:10', 'entry:3', 'page:10'] },
  'a record on the chain is JSON null': { map: objects(5, { [`site-releases/${id(4)}.json`]: raw('null') }), calls: ['page:10'] },
  'a record on the chain is a JSON string': { map: objects(5, { [`site-releases/${id(3)}.json`]: raw('"text"') }), calls: ['page:10'] },
  'a record lacks required fields': { map: objects(5, { [`site-releases/${id(2)}.json`]: json({ site: SITE, parent: null }) }), calls: ['page:10'] },
  'a record belongs to another site': { map: objects(5, { [`site-releases/${id(3)}.json`]: record(3, { site: 'other' }) }), calls: ['page:10', 'entry:3'] },
  'store fails on a record (unavailable)': { map: objects(5, { [`site-releases/${id(2)}.json`]: { throw: 'unavailable' } }), calls: ['page:10', 'page:10'] },
  'the chain has a cycle': { map: objects(4, { [`site-releases/${id(2)}.json`]: record(2, { parent: id(4) }) }), calls: ['page:10'] },
  'a release looked up by ID but not on the chain': { map: { ...objects(3), [`site-releases/${id(9)}.json`]: record(9, { parent: id(3) }) }, calls: ['entry:9', 'entry:9', 'isPublished:9', 'record:9'] },
  // The head release itself (the record the live ref names) cannot be read: #sync rethrows instead
  // of reporting a gap below it. Repeated, so a second operation re-reads it (failed reads are not cached).
  'the head release is missing': { map: objects(4, { [`site-releases/${id(4)}.json`]: 'missing' }), calls: ['page:10', 'page:10', 'entry:4', 'entry:2', 'isPublished:3', 'liveAt:2'] },
  'the head release is not JSON': { map: objects(4, { [`site-releases/${id(4)}.json`]: raw('{oops') }), calls: ['page:10', 'page:10', 'entry:4', 'isPublished:4'] },
  'the head release is JSON null': { map: objects(4, { [`site-releases/${id(4)}.json`]: raw('null') }), calls: ['page:10', 'entry:4', 'page:10'] },
  'the head release belongs to another site': { map: objects(4, { [`site-releases/${id(4)}.json`]: record(4, { site: 'other' }) }), calls: ['page:10', 'entry:4', 'page:10'] },
  'store fails on the head release': { map: objects(4, { [`site-releases/${id(4)}.json`]: { throw: 'unavailable' } }), calls: ['page:10', 'head', 'page:10'] },
  // Errors that are not StoreError pass through unchanged (not translated).
  'a non-StoreError on the ref': { map: objects(3, { 'refs/live.json': { throwPlain: 'socket gone' } }), calls: ['head', 'page'] },
  'a non-StoreError on a record': { map: objects(5, { [`site-releases/${id(3)}.json`]: { throwPlain: 'disk gone' } }), calls: ['page:10', 'page:10', 'entry:3'] },
  // ref.site is not checked by SiteHistory: a foreign ref is followed as if it were this site's.
  'a live ref that names another site': { map: objects(3, { 'refs/live.json': json({ site: 'other', site_release: id(3), generation: 3, committed_at: at(3) }) }), calls: ['head', 'page:10'] },
  // A parent that is not a site-release ID stops the walk without a GET for it.
  'a record whose parent is not a valid id': { map: objects(5, { [`site-releases/${id(3)}.json`]: record(3, { parent: 'sr_not-valid' }) }), calls: ['page:10', 'entry:1', 'page:10'] },
  'a parent pointing at an absent release, looked up repeatedly': { map: objects(5, { [`site-releases/${id(3)}.json`]: record(3, { parent: id(77) }) }), calls: ['page:10', 'entry:77', 'entry:77', 'isPublished:77', 'isPublished:77'] },
  'the newest release on the chain is the only one readable': { map: objects(3, { [`site-releases/${id(2)}.json`]: 'missing', [`site-releases/${id(1)}.json`]: 'missing' }), calls: ['entry:3', 'page:5', 'liveAt:1'] },
};

/** Runs a scenario against a SiteHistory module; returns per-call outcomes and GETs. */
async function run(mod, StoreErrorClass, { map, calls }) {
  const { store, reads } = storeOver(map, StoreErrorClass);
  const history = new mod.SiteHistory({ site: SITE, store });
  const results = [];
  let next = null;
  for (const call of calls) {
    const before = reads.length;
    const [op, arg] = call.split(':');
    const n = arg === undefined ? undefined : Number(arg);
    const result = await outcome(async () => {
      if (op === 'head') return history.head();
      if (op === 'page') {
        const page = await history.page({ limit: n ?? 20 });
        next = page.next;
        return page;
      }
      if (op === 'page-next') return history.page({ cursor: next, limit: n });
      if (op === 'entry') return history.entry(id(n));
      if (op === 'isPublished') return history.isPublished(id(n));
      if (op === 'liveAt') return history.liveAt(new Date(at(n)));
      if (op === 'record') return history.record(id(n));
      throw new Error(`unknown call ${call}`);
    });
    results.push({ call, result, reads: reads.slice(before) });
  }
  return results;
}

describe('SiteHistory through the raw reader: expected behaviour per matrix row', () => {
  const runNew = (name) => run(current, CurrentStoreError, SCENARIOS[name]);

  test('no live ref: head is null, no history, one GET per call', async () => {
    const [head, page] = await runNew('no live ref (before the first publication)');
    assert.deepEqual(head.result, { ok: null });
    assert.deepEqual(head.reads, ['refs/live.json']);
    assert.deepEqual(page.result.ok.entries, []);
  });

  for (const [name, problem, message] of [
    ['ref is not JSON', 'bad-record', 'refs/live.json is not valid JSON'],
    ['ref is JSON null', 'bad-record', 'refs/live.json does not name a site release'],
    ['ref is a JSON number', 'bad-record', 'refs/live.json does not name a site release'],
    ['ref names no valid site release', 'bad-record', 'refs/live.json does not name a site release'],
    ['store fails on the ref (unavailable)', 'store-unreachable', 'store read failed for refs/live.json: injected unavailable'],
    ['store fails on the ref (ambiguous)', 'store-unreachable', 'store read failed for refs/live.json: injected ambiguous'],
  ]) {
    test(`${name}: HistoryUnavailable(${problem})`, async () => {
      const [head] = await runNew(name);
      assert.deepEqual(head.result, { throws: { name: 'HistoryUnavailable', problem, message } });
      assert.deepEqual(head.reads, ['refs/live.json']);
    });
  }

  test('a healthy chain: the second page and lookups of known releases read only what is new', async () => {
    const [first, second, entryHead, entryOld] = await runNew('a healthy chain, two pages, then lookups');
    assert.deepEqual(first.result.ok.entries.map((e) => e.release), [id(7), id(6), id(5)]);
    assert.deepEqual(second.result.ok.entries.map((e) => e.release), [id(4), id(3), id(2)]);
    for (const call of [first, second]) assert.ok(call.reads.every((key) => key === 'refs/live.json' || key.startsWith('site-releases/')), 'only ref and site-release records');
    assert.ok(!second.reads.some((key) => first.reads.includes(key) && key !== 'refs/live.json'), 'records proven by the first operation are not read again');
    assert.equal(entryHead.result.ok.current, true);
    assert.equal(entryOld.result.ok.release, id(2));
  });

  for (const [name, problem] of [
    ['the head release is missing', 'missing-record'],
    ['the head release is not JSON', 'bad-record'],
    ['the head release is JSON null', 'bad-record'],
    ['the head release belongs to another site', 'bad-record'],
    ['store fails on the head release', 'store-unreachable'],
  ]) {
    test(`${name}: page() throws ${problem}, never a partial history, and re-reads it next time`, async () => {
      const calls = await runNew(name);
      const pages = calls.filter((c) => c.call.startsWith('page'));
      for (const page of pages) {
        assert.equal(page.result.throws?.name, 'HistoryUnavailable', JSON.stringify(page.result));
        assert.equal(page.result.throws.problem, problem);
        assert.ok(page.reads.includes(`site-releases/${id(4)}.json`), 'the head record is read again (failed reads are not cached)');
      }
    });
  }

  test('a store error that is not a StoreError passes through untranslated', async () => {
    const [head] = await runNew('a non-StoreError on the ref');
    assert.deepEqual(head.result, { throws: { name: 'TypeError', problem: null, message: 'socket gone' } });
  });

  test('a record that is not JSON is a bad record, never a crash', async () => {
    const [page] = await runNew('a record on the chain is not JSON');
    const text = JSON.stringify(page.result);
    assert.match(text, /is not valid JSON|bad-record/);
  });
});

describe('SiteHistory: old and new are identical per matrix row (results, errors and GETs per call)', { skip: oldSkip }, () => {
  for (const name of Object.keys(SCENARIOS)) {
    test(name, async () => {
      const oldChain = await import(pathToFileURL(path.join(OLD, 'dist', 'history', 'chain.js')).href);
      const { StoreError: OldStoreError } = await import(pathToFileURL(path.join(OLD, 'dist', 'store', 'errors.js')).href);
      const before = await run(oldChain, OldStoreError, SCENARIOS[name]);
      const after = await run(current, CurrentStoreError, SCENARIOS[name]);
      assert.deepEqual(after, before);
    });
  }
});
