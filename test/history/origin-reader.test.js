// The history origin reads through the package's raw reader. Per row of the
// reader matrix ("History origin"), the new HistoryService answers
// exactly what the old one did — HTTP status, problem header, body and the store GETs per operation —
// across two consecutive operations on one service, with missing, malformed and failing objects.
//
// The old HistoryService is the frozen build named by FOLIWAKE_OLD_ENGINE (9084a08, whose
// src/history/origin.ts equals the pre-P6a main). Without it the comparison is reported as SKIPPED;
// the expectations below run either way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import * as current from '../../dist/history/origin.js';
import { StoreError as CurrentStoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll } from '../publish/helpers.js';
import { LIVE_HOST, SITE, buildHistoryFixture, codeVariant } from './fixture.js';

const OLD = process.env.FOLIWAKE_OLD_ENGINE ? path.resolve(process.env.FOLIWAKE_OLD_ENGINE) : null;
const oldSkip = !OLD
  ? 'FOLIWAKE_OLD_ENGINE is not set (a built checkout of the old engine); SKIPPED, not passed'
  : !existsSync(path.join(OLD, 'dist', 'history', 'origin.js'))
    ? `FOLIWAKE_OLD_ENGINE=${OLD} has no built dist/; SKIPPED, not passed`
    : false;

const NOW = Date.parse('2026-10-27T12:00:00Z');
const NEW_HEAD = `sr_${'e'.repeat(32)}`;
let fx;
let memory;
let keys; // keys of the objects one published version (R2) needs

const json = (key) => memory.get(key).then((got) => JSON.parse(got.body.toString('utf8')));

before(async () => {
  memory = createMemoryStore();
  fx = await buildHistoryFixture(memory);
  const sr = await json(`site-releases/${fx.releases.R2}.json`);
  const cr = await json(`content-releases/${sr.content_release}.json`);
  const cd = await json(`code-releases/${sr.code_release}.json`);
  const home = cr.entries['/'];
  keys = {
    release: fx.releases.R2,
    olderRelease: `site-releases/${fx.releases.R1}.json`,
    cr: `content-releases/${sr.content_release}.json`,
    cd: `code-releases/${sr.code_release}.json`,
    shell: `code/${sr.code_release}/${cd.shell}`,
    body: `blobs/sha256/${home.body.slice('sha256:'.length)}`,
    media: home.media[0],
    codeFile: Object.keys(cd.files).find((file) => file !== cd.shell),
    codeRelease: sr.code_release,
    ref: 'refs/live.json',
    head: `site-releases/${fx.releases.RB}.json`,
  };
  // A code release whose shell digest matches replacement shell bytes (the digest check passes, the
  // parse or shape check then decides), and one that declares no digest for its shell.
  async function shellFault(text) {
    const replacements = new Map();
    const id = await codeVariant(memory, replacements, keys.release, (record) => {
      if (text === null) delete record.files[cd.shell];
      else record.files[cd.shell] = `sha256:${createHash('sha256').update(text).digest('hex')}`;
    });
    const siteKey = `site-releases/${keys.release}.json`;
    const faults = { [siteKey]: { text: replacements.get(siteKey)().toString() } };
    if (text !== null) faults[`code/${id}/${cd.shell}`] = { text };
    return faults;
  }
  keys.cdShellNotJson = await shellFault('not json');
  keys.cdShellNumber = await shellFault('42');
  keys.cdNoShellDigest = await shellFault(null);
  assert.ok(keys.media && keys.codeFile, 'the fixture page has media and a non-shell code file');
});
after(async () => {
  fx?.publisher.close();
  await cleanupAll();
});

/** Per-key faults over the fixture store, active once `armed`; records every GET key. */
function faultyStore(faults, StoreErrorClass) {
  const reads = [];
  const control = { armed: false };
  return {
    reads,
    control,
    store: {
      kind: 'faulty',
      async get(key) {
        reads.push(key);
        const fault = control.armed ? faults[key] : undefined;
        if (fault === 'missing') return { status: 'missing' };
        if (fault?.throw) throw new StoreErrorClass(fault.throw, `injected ${fault.throw}`);
        if (fault?.throwPlain) throw new TypeError(fault.throwPlain);
        // A text fault answers with those bytes whether or not the fixture holds the key (a synthetic
        // new head release, for example).
        if (typeof fault?.text === 'string') return { status: 'ok', body: Buffer.from(fault.text), token: '"fault"', contentType: 'application/json' };
        const got = await memory.get(key);
        if (got.status !== 'ok' || fault === undefined) return got;
        if (fault === 'tamper') return { ...got, body: Buffer.concat([got.body, Buffer.from(' tampered')]) };
        throw new Error(`unknown fault ${JSON.stringify(fault)}`);
      },
      async putCreateOnly() {
        throw new Error('history must never write');
      },
      async putIfMatch() {
        throw new Error('history must never write');
      },
    },
  };
}

function request(port, host, pathName, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathName, method: 'GET', headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const TEXT_TYPE = /^text\/|^application\/(json|javascript)|javascript/;
const HEADERS = ['x-foliwake-history-problem', 'x-foliwake-history-release', 'x-foliwake-history-rewritten-links', 'x-foliwake-history-time', 'x-foliwake-history-wrapper', 'x-foliwake-body-digest', 'content-type', 'cache-control', 'etag'];

/**
 * What a response says, independent of the listener port. Text bodies are compared after replacing
 * the port; any other body (images, fonts) is hashed byte for byte.
 */
function view(res, port) {
  const type = res.headers['content-type'] ?? '';
  const body = TEXT_TYPE.test(type) ? Buffer.from(res.body.toString('utf8').replaceAll(`:${port}`, ':PORT')) : res.body;
  return {
    status: res.status,
    headers: Object.fromEntries(HEADERS.map((h) => [h, res.headers[h] ?? null])),
    body: createHash('sha256').update(body).digest('hex'),
    length: res.body.length,
  };
}

/** A Set-Cookie header without its secret value: name and attributes. */
const cookieShape = (header) => (header ?? []).map((c) => c.replace(/^([^=]+)=[^;]*/, '$1=VALUE'));

async function outcome(fn) {
  try {
    return { ok: JSON.parse(JSON.stringify((await fn()) ?? null)) };
  } catch (error) {
    return { throws: { name: error.name, status: error.status ?? null, kind: error.kind ?? error.problem ?? null, message: error.message } };
  }
}

/**
 * Runs one scenario on one HistoryService built from `mod`; per operation: outcome + GETs.
 * `arm`: 'start' (faults from the first request) or 'after-open' (a session is established on the
 * healthy store first, so HTTP steps exercise #view's translation of the injected failure).
 * `sequence`: 'standard' (open, then twice: pages, assets, pages(), availability()) or
 * 'cold-availability' (open, then availability() twice before any page, then one page).
 */
async function run(mod, StoreErrorClass, { faults = {}, arm = 'start', sequence = 'standard' }) {
  const { store, reads, control } = faultyStore(faults, StoreErrorClass);
  if (arm === 'start') control.armed = true;
  const service = new mod.HistoryService({
    sites: [{ id: SITE, store, liveHosts: [LIVE_HOST], dbPath: fx.dbPath }],
    adminAlive: () => true,
    now: () => NOW,
    log: () => {},
  });
  const server = await service.listen({ port: 0 });
  const port = service.port;
  const results = [];
  const step = async (name, fn) => {
    const before = reads.length;
    const result = await outcome(fn);
    results.push({ name, result, reads: reads.slice(before) });
  };
  try {
    let session = null;
    await step('open', async () => {
      const opened = await service.open({ site: SITE, release: keys.release, adminSession: 'admin', timeZone: 'UTC' });
      if (!opened) return null;
      const url = new URL(opened.url);
      const entered = await request(port, url.host, `${url.pathname}${url.search}`);
      session = { host: url.host, cookie: entered.headers['set-cookie']?.[0]?.split(';')[0] ?? '' };
      return { release: opened.entry.release, status: entered.status, location: entered.headers.location ?? null, cookie: cookieShape(entered.headers['set-cookie']) };
    });
    control.armed = true;
    const get = async (p) => {
      if (!session) throw new Error('no session: open() did not succeed');
      return view(await request(port, session.host, p, { cookie: session.cookie }), port);
    };
    const availability = async () => {
      const report = await service.availability(SITE, keys.release);
      return report && { ...report, checkedAt: 'T' };
    };
    if (sequence === 'cold-availability') {
      await step('availability() cold #1', availability);
      await step('availability() cold #2', availability);
      await step('page / after availability', () => get('/'));
    } else {
      // Two consecutive operations of each kind on the same service (caches carry over).
      for (const round of [1, 2]) {
        await step(`page / #${round}`, () => get('/'));
        await step(`page /about #${round}`, () => get('/about'));
        await step(`media #${round}`, () => get(`/${keys.media}`));
        await step(`code #${round}`, () => get(`/code/${keys.codeRelease}/${keys.codeFile}`));
        await step(`pages() #${round}`, () => service.pages(SITE, keys.release));
        await step(`availability() #${round}`, availability);
      }
    }
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
  return results;
}

// Scenarios: per matrix row of the history origin.
const f = (faults, more = {}) => ({ faults, ...more });
const SCENARIOS = () => ({
  healthy: f({}),
  'healthy, cold availability first': f({}, { sequence: 'cold-availability' }),
  'shell missing, cold availability first': f({ [keys.shell]: 'missing' }, { sequence: 'cold-availability' }),
  'content release missing': f({ [keys.cr]: 'missing' }),
  'content release not JSON': f({ [keys.cr]: { text: '{"entries":' } }),
  'content release JSON null': f({ [keys.cr]: { text: 'null' } }),
  'content release JSON array': f({ [keys.cr]: { text: '[]' } }),
  'content release without entries': f({ [keys.cr]: { text: '{"schema":"content-release/1"}' } }),
  'content release: store unavailable': f({ [keys.cr]: { throw: 'unavailable' } }),
  'code release missing': f({ [keys.cd]: 'missing' }),
  'code release not JSON': f({ [keys.cd]: { text: 'nope' } }),
  'code release a JSON number': f({ [keys.cd]: { text: '7' } }),
  'code release without files': f({ [keys.cd]: { text: '{"shell":"x"}' } }),
  'code release: non-StoreError': f({ [keys.cd]: { throwPlain: 'socket gone' } }),
  'page shell missing': f({ [keys.shell]: 'missing' }),
  'page shell tampered (digest)': f({ [keys.shell]: 'tamper' }),
  'page shell with a matching digest but not JSON': f(keys.cdShellNotJson),
  'page shell with a matching digest but a JSON number': f(keys.cdShellNumber),
  'code release declares no digest for its shell': f(keys.cdNoShellDigest),
  'page body missing': f({ [keys.body]: 'missing' }),
  'page body tampered (digest)': f({ [keys.body]: 'tamper' }),
  'page body: store ambiguous': f({ [keys.body]: { throw: 'ambiguous' } }),
  'media missing': f({ [keys.media]: 'missing' }),
  'media tampered': f({ [keys.media]: 'tamper' }),
  'media: store unavailable': f({ [keys.media]: { throw: 'unavailable' } }),
  'code file missing': f({ [`code/${keys.codeRelease}/${keys.codeFile}`]: 'missing' }),
  'code file tampered': f({ [`code/${keys.codeRelease}/${keys.codeFile}`]: 'tamper' }),
  'code file: store unavailable': f({ [`code/${keys.codeRelease}/${keys.codeFile}`]: { throw: 'unavailable' } }),
  'an older release on the chain missing': f({ [keys.olderRelease]: 'missing' }),
  // Chain failures (through SiteHistory): open() propagates HistoryUnavailable; with a session
  // established first, every HTTP request translates it (#view → 500 bad-record / 503).
  'open(): live ref not JSON': f({ [keys.ref]: { text: '{' } }),
  'open(): head release missing': f({ [keys.head]: 'missing' }),
  'open(): head release not JSON': f({ [keys.head]: { text: '[' } }),
  'open(): store unavailable on the ref': f({ [keys.ref]: { throw: 'unavailable' } }),
  'after open: live ref not JSON': f({ [keys.ref]: { text: '{' } }, { arm: 'after-open' }),
  // The head release proven during open() is cached by SiteHistory: corrupting it later changes nothing.
  'after open: the cached head release is corrupted': f({ [keys.head]: { text: '[' } }, { arm: 'after-open' }),
  // A new head that is not cached yet: the ref moves to it, and it is unreadable or foreign.
  'after open: the ref moves to a new release that is not JSON': f({ [keys.ref]: { text: JSON.stringify({ site: SITE, site_release: NEW_HEAD, generation: 99 }) }, [`site-releases/${NEW_HEAD}.json`]: { text: '[' } }, { arm: 'after-open' }),
  'after open: the ref moves to a new release of another site': f({ [keys.ref]: { text: JSON.stringify({ site: SITE, site_release: NEW_HEAD, generation: 99 }) }, [`site-releases/${NEW_HEAD}.json`]: { text: JSON.stringify({ site: 'other', parent: null, content_release: 'cr_x', code_release: 'cd_x' }) } }, { arm: 'after-open' }),
  'after open: the ref moves to a new release that is missing': f({ [keys.ref]: { text: JSON.stringify({ site: SITE, site_release: NEW_HEAD, generation: 99 }) }, [`site-releases/${NEW_HEAD}.json`]: 'missing' }, { arm: 'after-open' }),
  'after open: store unavailable on the ref': f({ [keys.ref]: { throw: 'unavailable' } }, { arm: 'after-open' }),
});

describe('history origin through the raw reader: expected behaviour per matrix row', () => {
  const runNew = (name) => run(current, CurrentStoreError, SCENARIOS()[name]);
  const at = (results, name) => results.find((r) => r.name === name);

  test('healthy: page, assets, pages() and availability; records are read once and then cached', async () => {
    const results = await runNew('healthy');
    assert.equal(at(results, 'page / #1').result.ok.status, 200);
    assert.equal(at(results, 'media #1').result.ok.status, 200);
    assert.equal(at(results, 'code #1').result.ok.status, 200);
    assert.equal(at(results, 'availability() #1').result.ok.state, 'available');
    const second = at(results, 'page / #2').reads;
    assert.ok(!second.includes(keys.cr) && !second.includes(keys.cd) && !second.includes(keys.shell), 'release records and the shell come from the cache');
    assert.ok(second.includes(keys.body), 'page bodies are never cached');
  });

  // `cached`: #record caches any JSON object (arrays included); the entries/files check runs later in
  // #view on every call, so such a record fails again without being read again. Records that fail in
  // #record itself (missing, not JSON, not an object, store error) are never cached and are re-read.
  for (const [name, status, problem, cached] of [
    ['content release missing', 404, 'missing-record', false],
    ['content release not JSON', 500, 'integrity', false],
    ['content release JSON null', 500, 'integrity', false],
    ['content release JSON array', 500, 'integrity', true],
    ['content release without entries', 500, 'integrity', true],
    ['content release: store unavailable', 503, 'store-unreachable', false],
    ['code release missing', 404, 'missing-record', false],
    ['code release not JSON', 500, 'integrity', false],
    ['code release without files', 500, 'integrity', true],
  ]) {
    test(`${name}: pages() → HistoryProblem ${status} ${problem}; ${cached ? 'cached, not re-read' : 're-read on the next operation'}`, async () => {
      const results = await runNew(name);
      for (const round of [1, 2]) {
        const call = at(results, `pages() #${round}`);
        assert.deepEqual([call.result.throws?.status, call.result.throws?.kind], [status, problem], JSON.stringify(call.result));
      }
      const key = name.startsWith('content') ? keys.cr : keys.cd;
      assert.equal(at(results, 'pages() #2').reads.includes(key), !cached);
    });
  }

  test('cold availability(): the shell is read twice the first time (verification loop + #shell), once once cached', async () => {
    const [, first, second] = await runNew('healthy, cold availability first');
    assert.equal(first.result.ok.state, 'available');
    assert.equal(first.reads.filter((k) => k === keys.shell).length, 2);
    assert.equal(second.reads.filter((k) => k === keys.shell).length, 1);
  });

  for (const name of ['open(): live ref not JSON', 'open(): head release missing', 'open(): head release not JSON', 'open(): store unavailable on the ref']) {
    test(`${name}: open() propagates HistoryUnavailable untranslated`, async () => {
      const [open] = await runNew(name);
      assert.equal(open.result.throws?.name, 'HistoryUnavailable', JSON.stringify(open.result));
    });
  }

  for (const [name, status, problem] of [
    ['after open: live ref not JSON', 500, ['bad-record']],
    // A new head that cannot be read: SiteHistory.#sync rethrows the head failure itself (nothing
    // fresh was read yet), so #view answers with that problem.
    ['after open: the ref moves to a new release that is not JSON', 500, ['bad-record']],
    ['after open: the ref moves to a new release of another site', 500, ['bad-record']],
    ['after open: the ref moves to a new release that is missing', 500, ['missing-record']],
    ['after open: the cached head release is corrupted', 200, [null]],
    ['after open: store unavailable on the ref', 503, ['store-unreachable']],
  ]) {
    test(`${name}: every page request answers ${status} ${problem.join(' or ')}`, async () => {
      const results = await runNew(name);
      for (const round of [1, 2]) {
        const page = at(results, `page / #${round}`).result.ok;
        assert.equal(page.status, status);
        assert.ok(problem.includes(page.headers['x-foliwake-history-problem']), String(page.headers['x-foliwake-history-problem']));
      }
    });
  }

  test('a store failure on an asset is 503 store-unreachable, not a missing or corrupt object', async () => {
    for (const name of ['media: store unavailable', 'code file: store unavailable']) {
      const results = await runNew(name);
      const asset = at(results, name.startsWith('media') ? 'media #1' : 'code #1').result.ok;
      assert.deepEqual([asset.status, asset.headers['x-foliwake-history-problem']], [503, 'store-unreachable'], name);
    }
  });

  test('a store error that is not a StoreError passes through untranslated', async () => {
    const results = await runNew('code release: non-StoreError');
    assert.deepEqual(at(results, 'pages() #1').result.throws, { name: 'TypeError', status: null, kind: null, message: 'socket gone' });
  });
});

describe('history origin: old and new are identical per matrix row (HTTP, results, errors and GETs per operation)', { skip: oldSkip }, () => {
  test('every scenario', async () => {
    const oldOrigin = await import(pathToFileURL(path.join(OLD, 'dist', 'history', 'origin.js')).href);
    const { StoreError: OldStoreError } = await import(pathToFileURL(path.join(OLD, 'dist', 'store', 'errors.js')).href);
    for (const [name, faults] of Object.entries(SCENARIOS())) {
      const before = await run(oldOrigin, OldStoreError, faults);
      const after = await run(current, CurrentStoreError, faults);
      assert.deepEqual(after, before, name);
    }
  });
});
