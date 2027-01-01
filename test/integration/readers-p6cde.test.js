// The integration release reads
// and engine.ref (P6c), the admin channel()/comparePage reads (P6d) and the site binding's ref and
// site-release reads (P6e) go through the package's raw reader. Per row of the reader matrix
// (§4–§6), compare results, errors and store GETs for missing, malformed, falsy and failing objects.
// Damaged code releases have their own expectations below.
//
// engine.ref and comparePage build their own S3 store from the site configuration: they are driven
// against a small in-memory S3 endpoint in this file (fault injection at the HTTP level, every GET
// recorded); the other functions take a store and get a fault-injecting one.
//
// The old code is the frozen build named by FOLIWAKE_OLD_ENGINE (9084a08, whose read paths in these
// files equal the pre-P6c main). Without it the comparison is reported as SKIPPED; the expectations
// below run either way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { StoreError as CurrentStoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { SITE, buildHistoryFixture } from '../history/fixture.js';
import { cleanupAll } from '../publish/helpers.js';

const OLD = process.env.FOLIWAKE_OLD_ENGINE ? path.resolve(process.env.FOLIWAKE_OLD_ENGINE) : null;
const oldSkip = !OLD
  ? 'FOLIWAKE_OLD_ENGINE is not set (a built checkout of the old engine); SKIPPED, not passed'
  : !existsSync(path.join(OLD, 'dist', 'sites', 'binding.js'))
    ? `FOLIWAKE_OLD_ENGINE=${OLD} has no built dist/; SKIPPED, not passed`
    : false;

const MODULES = [
  'integration/release.js',
  'integration/engine.js',
  'admin/release.js',
  'admin/compare.js',
  'sites/binding.js',
  'store/errors.js',
];
async function load(root) {
  const mods = {};
  for (const file of MODULES) mods[file] = await import(pathToFileURL(path.join(root, 'dist', file)).href);
  return mods;
}

let fx;
let memory;
let k; // fixture keys
let s3; // the in-memory S3 endpoint
const dirs = [];

const json = (key) => memory.get(key).then((got) => JSON.parse(got.body.toString('utf8')));
const hexOf = (digest) => digest.slice('sha256:'.length);

before(async () => {
  memory = createMemoryStore();
  fx = await buildHistoryFixture(memory);
  const previewed = await fx.publisher.preview({ pages: ['home'], requestedBy: 'fixture' });
  assert.equal(previewed.state, 'done', JSON.stringify(previewed));
  const ref = await json('refs/live.json');
  const sr = await json(`site-releases/${ref.site_release}.json`);
  const pref = await json('refs/preview.json');
  const psr = await json(`preview/site-releases/${pref.site_release}.json`);
  const pcr = await json(`preview/content-releases/${psr.content_release}.json`);
  const pcd = await json(`code-releases/${psr.code_release}.json`);
  const cr = await json(`content-releases/${sr.content_release}.json`);
  k = {
    ref: 'refs/live.json',
    head: `site-releases/${ref.site_release}.json`,
    parent: `site-releases/${sr.parent}.json`,
    cr: `content-releases/${sr.content_release}.json`,
    cd: `code-releases/${sr.code_release}.json`,
    body: `blobs/sha256/${hexOf(cr.entries['/'].body)}`,
    pref: 'refs/preview.json',
    previewRelease: pref.site_release,
    phead: `preview/site-releases/${pref.site_release}.json`,
    pcr: `preview/content-releases/${psr.content_release}.json`,
    pcd: `code-releases/${psr.code_release}.json`,
    pshell: `code/${psr.code_release}/${pcd.shell}`,
    pbody: `preview/blobs/sha256/${hexOf(pcr.entries['/'].body)}`,
    pbodyDigest: pcr.entries['/'].body,
    siteJson: 'site.json',
  };
  s3 = await fakeS3();
});
after(async () => {
  fx?.publisher.close();
  s3?.server.close();
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  await cleanupAll();
});

/** One fault applied to a memory read: missing, bytes, a store error or a plain error. */
async function faulted(faults, key, StoreErrorClass) {
  const fault = faults[key];
  if (fault === 'missing') return { status: 'missing' };
  if (fault?.throw) throw new StoreErrorClass(fault.throw, `injected ${fault.throw}`);
  if (fault?.throwPlain) throw new TypeError(fault.throwPlain);
  if (typeof fault?.text === 'string')
    return { status: 'ok', body: Buffer.from(fault.text), token: '"fault"', contentType: 'application/json' };
  const got = await memory.get(key);
  if (got.status !== 'ok' || fault === undefined) return got;
  if (fault === 'tamper') return { ...got, body: Buffer.concat([got.body, Buffer.from(' tampered')]) };
  throw new Error(`unknown fault ${JSON.stringify(fault)}`);
}

/** A fault-injecting store over the fixture; writes go to an overlay; every call is recorded. */
function faultyStore(faults, StoreErrorClass) {
  const calls = [];
  const overlay = new Map();
  return {
    calls,
    store: {
      kind: 'faulty',
      async get(key) {
        calls.push(`get ${key}`);
        if (overlay.has(key))
          return { status: 'ok', body: overlay.get(key), token: '"overlay"', contentType: 'application/json' };
        return faulted(faults, key, StoreErrorClass);
      },
      async putCreateOnly(key, bytes) {
        calls.push(`putCreateOnly ${key} ${Buffer.from(bytes).toString('utf8')}`);
        if (overlay.has(key) || (await memory.get(key)).status === 'ok') return { status: 'exists' };
        overlay.set(key, Buffer.from(bytes));
        return { status: 'created', token: '"created"' };
      },
    },
  };
}

/** An in-memory, path-style S3 endpoint over the fixture: GET only; faults per scenario; GETs recorded. */
async function fakeS3() {
  const state = { faults: {}, gets: [] };
  const server = http.createServer(async (req, res) => {
    const [, bucket, ...rest] = new URL(req.url, 'http://x').pathname.split('/');
    const key = rest.map(decodeURIComponent).join('/');
    if (req.method !== 'GET' || bucket !== 'fake') {
      res.writeHead(405).end();
      return;
    }
    state.gets.push(key);
    const fault = state.faults[key];
    if (fault?.throw) {
      res.writeHead(500, { 'content-type': 'application/xml' }).end('<Error><Code>InternalError</Code></Error>');
      return;
    }
    if (fault?.throwPlain) {
      // A transport failure: the connection is dropped without an answer.
      req.socket.destroy();
      return;
    }
    const got = await faulted(state.faults, key, CurrentStoreError);
    if (got.status !== 'ok') {
      res.writeHead(404, { 'content-type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
      return;
    }
    res.writeHead(200, { etag: '"e"', 'content-type': got.contentType ?? 'application/octet-stream' }).end(got.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // Placeholder credentials for the fake endpoint only (it never checks signatures).
  const config = {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    bucket: 'fake',
    region: 'us-east-1',
    accessKeyId: 'fake-id',
    secretAccessKey: 'fake-secret',
    timeoutMs: 5000,
    throttleRetries: 0,
  };
  return { server, state, config };
}

/** A thrown error or a returned value, as data (paths of temporary directories replaced). */
async function outcome(fn, tmp = null) {
  const scrub = (text) => (tmp ? String(text).replaceAll(tmp, '<TMP>') : String(text));
  try {
    return {
      ok: JSON.parse(
        scrub(JSON.stringify((await fn()) ?? null, (_, v) => (v instanceof Map ? Object.fromEntries(v) : v))),
      ),
    };
  } catch (error) {
    return {
      throws: {
        name: error?.name,
        code: error?.code ?? error?.kind ?? null,
        status: error?.status ?? null,
        message: scrub(error?.message),
      },
    };
  }
}

const text = (value) => ({ text: typeof value === 'string' ? value : JSON.stringify(value) });

// ------------------------------------------------------------------ scenarios

const REF_FAULTS = (key) => ({
  [`${key} missing`]: { [key]: 'missing' },
  [`${key} not JSON`]: { [key]: text('{') },
  [`${key} JSON null`]: { [key]: text('null') },
  [`${key} JSON false`]: { [key]: text('false') },
  [`${key} JSON 42`]: { [key]: text('42') },
  [`${key} JSON "x"`]: { [key]: text('"x"') },
  [`${key} []`]: { [key]: text('[]') },
  [`${key} {}`]: { [key]: text('{}') },
  [`${key} site_release not a string`]: {
    [key]: text({ schema: 'site-ref/1', site: SITE, site_release: 7, generation: 1 }),
  },
  [`${key} site_release "nope"`]: {
    [key]: text({ schema: 'site-ref/1', site: SITE, site_release: 'nope', generation: 1 }),
  },
  [`${key} site_release "../x"`]: {
    [key]: text({ schema: 'site-ref/1', site: SITE, site_release: '../x', generation: 1 }),
  },
  [`${key} other schema`]: { [key]: text({ schema: 'other/1', site: SITE, site_release: 'sr_x', generation: 1 }) },
  [`${key}: store unavailable`]: { [key]: { throw: 'unavailable' } },
  [`${key}: non-StoreError`]: { [key]: { throwPlain: 'socket gone' } },
});
const RECORD_FAULTS = (name, key) => ({
  [`${name} missing`]: { [key]: 'missing' },
  [`${name} not JSON`]: { [key]: text('[') },
  [`${name} JSON null`]: { [key]: text('null') },
  [`${name} JSON 42`]: { [key]: text('42') },
  [`${name} {}`]: { [key]: text('{}') },
  [`${name}: store unavailable`]: { [key]: { throw: 'unavailable' } },
});

const CHANNEL_SCENARIOS = () => ({
  healthy: {},
  ...REF_FAULTS(k.ref),
  ...REF_FAULTS(k.pref),
  ...RECORD_FAULTS('live head release', k.head),
  ...RECORD_FAULTS('live content release', k.cr),
  ...RECORD_FAULTS('preview head release', k.phead),
  ...RECORD_FAULTS('preview content release', k.pcr),
  'live content release without entries': { [k.cr]: text({ schema: 'content-release/1' }) },
  'live head release without a content release': {
    [k.head]: text({ schema: 'site-release/1', site: SITE, parent: null }),
  },
  // Page bodies (comparePage only).
  'live body missing': { [k.body]: 'missing' },
  'live body tampered': { [k.body]: 'tamper' },
  'live body: store unavailable': { [k.body]: { throw: 'unavailable' } },
  'preview body missing': { [k.pbody]: 'missing' },
  'preview body tampered': { [k.pbody]: 'tamper' },
  'preview body: dropped connection': { [k.pbody]: { throwPlain: 'socket gone' } },
});
const PREVIEW_RELEASE_SCENARIOS = () => ({
  healthy: {},
  ...RECORD_FAULTS('preview head release', k.phead),
  ...RECORD_FAULTS('preview content release', k.pcr),
  ...RECORD_FAULTS('preview code release', k.pcd),
  ...RECORD_FAULTS('preview shell', k.pshell),
  'preview body missing': { [k.pbody]: 'missing' },
  'preview body tampered': { [k.pbody]: 'tamper' },
  'preview body: store unavailable': { [k.pbody]: { throw: 'unavailable' } },
});
const BINDING_SCENARIOS = () => ({
  healthy: {},
  ...REF_FAULTS(k.ref),
  ...REF_FAULTS(k.pref),
  ...RECORD_FAULTS('live head release', k.head),
  ...RECORD_FAULTS('live parent release', k.parent),
  ...RECORD_FAULTS('preview head release', k.phead),
  'live parent with another schema': { [k.parent]: text({ schema: 'other/1', parent: null }) },
  'live parent pointing at itself (chain bound)': {
    [k.parent]: text({
      schema: 'site-release/1',
      parent: k.parent.slice('site-releases/'.length, -'.json'.length),
      content_release: 'cr_x',
      code_release: 'cd_x',
    }),
  },
  'live content release missing': { [k.cr]: 'missing' },
  'live code release missing': { [k.cd]: 'missing' },
  'site.json present (bound to this site)': {
    [k.siteJson]: text({
      schema: 'site-binding/1',
      site: SITE,
      storage_target: 'target-a',
      created_at: '2026-10-01T00:00:00.000Z',
    }),
  },
});

// ------------------------------------------------------------------ runs (per module set)

/** P6c: readPreviewRelease → readShell → readPreviewBody, then readChannel(live/preview), twice. */
async function runIntegration(mods, faults) {
  const { readPreviewRelease, readPreviewBody, readShell, readChannel } = mods['integration/release.js'];
  const { store, calls } = faultyStore(faults, mods['store/errors.js'].StoreError);
  const results = [];
  const step = async (name, fn) => {
    const before = calls.length;
    results.push({ name, result: await outcome(fn), calls: calls.slice(before) });
  };
  for (const round of [1, 2]) {
    let release = null;
    await step(
      `readPreviewRelease #${round}`,
      async () => (release = await readPreviewRelease(store, k.previewRelease)),
    );
    await step(`readShell #${round}`, () => (release ? readShell(store, release) : 'no release'));
    await step(`readPreviewBody #${round}`, async () => (await readPreviewBody(store, k.pbodyDigest)).length);
    await step(`readChannel live #${round}`, () => readChannel(store, 'live'));
    await step(`readChannel preview #${round}`, () => readChannel(store, 'preview'));
  }
  return results;
}

/** P6c: engine.ref(live/preview) through the S3 endpoint. */
async function runEngineRef(mods, faults) {
  s3.state.faults = faults;
  const engine = await mods['integration/engine.js'].createSiteEngine({
    id: SITE,
    store: { ...s3.config },
    cache: {},
    sources: [],
  });
  const results = [];
  for (const round of [1, 2]) {
    for (const channel of ['live', 'preview']) {
      const before = s3.state.gets.length;
      results.push({
        name: `ref ${channel} #${round}`,
        result: await outcome(() => engine.ref(channel)),
        gets: s3.state.gets.slice(before),
      });
    }
  }
  engine.close();
  return results;
}

/** P6d: admin channel(live/preview) over the faulty store, and comparePage('home') over S3. */
async function runAdmin(mods, faults) {
  const { channel } = mods['admin/release.js'];
  const { store, calls } = faultyStore(faults, mods['store/errors.js'].StoreError);
  const results = [];
  for (const round of [1, 2]) {
    for (const name of ['live', 'preview']) {
      const before = calls.length;
      results.push({
        name: `channel ${name} #${round}`,
        result: await outcome(() => channel(store, name)),
        calls: calls.slice(before),
      });
    }
    s3.state.faults = faults;
    const before = s3.state.gets.length;
    const site = { id: SITE, missingCredentials: [], store: { ...s3.config } };
    const compared = await outcome(() =>
      mods['admin/compare.js'].comparePage(site, 'home', {
        expectedPreview: null,
        signal: new AbortController().signal,
        timeoutMs: 5000,
      }),
    );
    results.push({ name: `comparePage home #${round}`, result: compared, gets: s3.state.gets.slice(before) });
  }
  return results;
}

/** P6e: inspectBinding (use/adopt) and adoptSite on a fresh state directory, twice. */
async function runBinding(mods, faults) {
  const { inspectBinding, adoptSite } = mods['sites/binding.js'];
  const { store, calls } = faultyStore(faults, mods['store/errors.js'].StoreError);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'foliwake-p6e-'));
  dirs.push(tmp);
  const site = {
    id: SITE,
    storageTarget: 'target-a',
    stateDir: path.join(tmp, 'state'),
    dbPath: path.join(tmp, 'state', 'publisher.sqlite'),
    store: { bucket: 'fixture-bucket' },
  };
  const now = () => new Date('2026-10-28T00:00:00.000Z');
  const results = [];
  const step = async (name, fn) => {
    const before = calls.length;
    results.push({ name, result: await outcome(fn, tmp), calls: calls.slice(before) });
  };
  for (const round of [1, 2]) {
    await step(`inspectBinding adopt #${round}`, () => inspectBinding({ store, site, intent: 'adopt' }));
    await step(`adoptSite #${round}`, () => adoptSite({ store, site, requestedBy: 'test', now }));
  }
  const stateFile = await readFile(path.join(site.stateDir, 'site-binding.json'), 'utf8').catch(() => null);
  return { results, stateFile };
}

const RUNS = {
  'P6c integration release': [runIntegration, PREVIEW_RELEASE_SCENARIOS],
  'P6c integration readChannel/engine.ref': [
    async (mods, faults) => ({
      integration: await runIntegration(mods, faults),
      engine: await runEngineRef(mods, faults),
    }),
    CHANNEL_SCENARIOS,
  ],
  'P6d admin channel/comparePage': [runAdmin, CHANNEL_SCENARIOS],
  'P6e binding': [runBinding, BINDING_SCENARIOS],
};

// Changed by design. A damaged code record now stops the release read before the shell is requested.
const DAMAGED_CODE = ['preview code release JSON null', 'preview code release JSON 42', 'preview code release {}'];

function expectedDamagedCode(row) {
  if (row.name.startsWith('readShell #')) return { name: row.name, result: { ok: 'no release' }, calls: [] };
  if (!row.name.startsWith('readPreviewRelease #')) return row;
  const id = k.pcd.slice('code-releases/'.length, -'.json'.length);
  const message = `Code release ${id}: the record does not hash to its ID (including site_settings)`;
  const result = { throws: { name: 'ReleaseReadError', code: null, status: null, message } };
  return { ...row, result };
}

// ------------------------------------------------------------------ expectations on the new code

describe('P6c–e through the raw reader: expected behaviour per matrix row', () => {
  let mods;
  before(async () => {
    mods = await load(path.resolve('.'));
  });
  const at = (results, name) => results.find((r) => r.name === name);

  test('damaged code stops both release reads and neither attempts to read the shell', async () => {
    for (const name of DAMAGED_CODE) {
      const rows = await runIntegration(mods, PREVIEW_RELEASE_SCENARIOS()[name]);
      for (const round of [1, 2]) {
        const release = at(rows, `readPreviewRelease #${round}`);
        assert.deepEqual(release.calls, [`get ${k.phead}`, `get ${k.pcr}`, `get ${k.pcd}`], name);
        assert.deepEqual(release, expectedDamagedCode(release), name);
        const shell = at(rows, `readShell #${round}`);
        assert.deepEqual(shell, expectedDamagedCode(shell), name);
      }
    }
  });

  test('release errors name the missing or invalid key and a malformed ref keeps its SyntaxError', async () => {
    const healthy = await runIntegration(mods, {});
    assert.ok(at(healthy, 'readPreviewRelease #1').result.ok);
    assert.ok(at(healthy, 'readChannel live #1').result.ok);
    const missing = await runIntegration(mods, { [k.pcr]: 'missing' });
    assert.deepEqual(at(missing, 'readPreviewRelease #1').result.throws, {
      name: 'ReleaseReadError',
      code: null,
      status: null,
      message: `${k.pcr} is missing from the store`,
    });
    const bad = await runIntegration(mods, { [k.phead]: text('[') });
    assert.equal(at(bad, 'readPreviewRelease #1').result.throws.message, `${k.phead} is not valid JSON`);
    const badRef = await runIntegration(mods, { [k.ref]: text('{') });
    assert.equal(at(badRef, 'readChannel live #1').result.throws.name, 'SyntaxError');
    const nullRef = await runIntegration(mods, { [k.ref]: text('null') });
    assert.equal(
      at(nullRef, 'readChannel live #1').result.throws.name,
      'TypeError',
      'a JSON null ref is trusted and fails on its field, as before',
    );
    assert.deepEqual(at(await runIntegration(mods, { [k.ref]: 'missing' }), 'readChannel live #1').result, {
      ok: null,
    });
  });

  test('engine.ref distinguishes a missing ref, a syntax error and a store failure', async () => {
    assert.deepEqual((await runEngineRef(mods, { [k.ref]: 'missing' }))[0].result, { ok: null });
    assert.equal((await runEngineRef(mods, { [k.ref]: text('{') }))[0].result.throws.name, 'SyntaxError');
    assert.equal((await runEngineRef(mods, { [k.ref]: { throw: 'unavailable' } }))[0].result.throws.name, 'StoreError');
    const healthy = await runEngineRef(mods, {});
    assert.equal(healthy[0].result.ok.siteRelease, k.head.slice('site-releases/'.length, -'.json'.length));
    assert.deepEqual(healthy[0].gets, [k.ref], 'one GET per call');
  });

  test('channel returns null for an unusable ref and preserves a JSON syntax error', async () => {
    for (const fault of [text('null'), text('false'), text('[]'), text('{}'), 'missing']) {
      assert.deepEqual(
        at(await runAdmin(mods, { [k.ref]: fault }), 'channel live #1').result,
        { ok: null },
        JSON.stringify(fault),
      );
    }
    const bad = at(await runAdmin(mods, { [k.head]: text('[') }), 'channel live #1').result.throws;
    assert.equal(bad.name, 'SyntaxError');
    assert.equal(
      at(await runAdmin(mods, { [k.cr]: 'missing' }), 'channel live #1').result.throws.message,
      'the release records of live are unreadable',
    );
    const compared = at(await runAdmin(mods, { [k.head]: text('[') }), 'comparePage home #1').result.throws;
    assert.deepEqual([compared.status, compared.code], [500, 'INTEGRITY']);
    assert.match(compared.message, /JSON/);
    for (const [fault, message] of [
      ['missing', /missing from storage/],
      ['tamper', /failed its digest check/],
    ]) {
      const body = at(await runAdmin(mods, { [k.body]: fault }), 'comparePage home #1').result.throws;
      assert.deepEqual([body.status, body.code], [500, 'INTEGRITY'], fault);
      assert.match(body.message, message);
    }
    const unavailable = at(await runAdmin(mods, { [k.pref]: { throw: 'unavailable' } }), 'comparePage home #1').result
      .throws;
    assert.deepEqual([unavailable.status, unavailable.code], [503, 'STORE_UNAVAILABLE']);
  });

  test('adoption distinguishes missing and malformed records and detects unreadable live refs', async () => {
    const healthy = await runBinding(mods, {});
    assert.equal(
      at(healthy.results, 'adoptSite #1').result.ok.state,
      'adopted',
      JSON.stringify(at(healthy.results, 'adoptSite #1').result),
    );
    const malformed = at((await runBinding(mods, { [k.parent]: text('[') })).results, 'adoptSite #1').result.throws;
    assert.equal(malformed.code, 'SITE_BINDING_CONFLICT');
    assert.match(malformed.message, new RegExp(`${k.parent.replace(/[.]/g, '\\.')} is malformed`));
    const missing = at((await runBinding(mods, { [k.parent]: 'missing' })).results, 'adoptSite #1').result.throws;
    assert.match(missing.message, / is missing\)/);
    const badRef = await runBinding(mods, { [k.ref]: text('{') });
    assert.equal(at(badRef.results, 'inspectBinding adopt #1').result.ok.live, true, 'status only: present');
    assert.match(
      at(badRef.results, 'adoptSite #1').result.throws.message,
      /refs\/live\.json is not a site-ref\/1 record/,
    );
  });
});

// ------------------------------------------------------------------ old vs new

describe('compare results, errors and store calls per matrix row', { skip: oldSkip }, () => {
  for (const [label, [run, scenarios]] of Object.entries(RUNS)) {
    test(label, async () => {
      const oldMods = await load(OLD);
      const newMods = await load(path.resolve('.'));
      for (const [name, faults] of Object.entries(scenarios())) {
        const before = await run(oldMods, faults);
        const after = await run(newMods, faults);
        const expected = DAMAGED_CODE.includes(name) ? before.map(expectedDamagedCode) : before;
        assert.deepEqual(after, expected, `${label}: ${name}`);
      }
    });
  }
});
