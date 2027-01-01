// The origin server reads through the package's raw reader. Per row of the
// reader matrix ("Origin server"), compare the listeners except for the deliberate changes below.
// Check HTTP status, headers, body and the store GETs per request across
// two consecutive rounds on one listener (handler caches carry over), with missing, malformed,
// falsy and failing objects, on the live and the preview channel (branch hosts included).
//
// The old origin is the frozen build named by FOLIWAKE_OLD_ENGINE (9084a08, whose
// src/origin/server.ts equals the pre-P6b main). Without it the comparison is reported as SKIPPED;
// the expectations below run either way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import * as current from '@foliwake/origin/server';
import { createBranchManager } from '../../dist/branches/index.js';
import { branchHostKey, branchLabel, branchRefKey, selectionKey } from '@foliwake/release-formats/branches';
import { StoreError as CurrentStoreError } from '../../dist/store/errors.js';
import { canonicalBytes, contentReleaseId, contentReleaseRecord } from '../../dist/publish/records.js';
import { newSiteReleaseId } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from '../history/fixture.js';
import { appendFile } from 'node:fs/promises';
import { cleanupAll, commitCode } from '../publish/helpers.js';

const OLD = process.env.FOLIWAKE_OLD_ENGINE ? path.resolve(process.env.FOLIWAKE_OLD_ENGINE) : null;
const oldSkip = !OLD
  ? 'FOLIWAKE_OLD_ENGINE is not set (a built checkout of the old engine); SKIPPED, not passed'
  : !existsSync(path.join(OLD, 'dist', 'origin', 'server.js'))
    ? `FOLIWAKE_OLD_ENGINE=${OLD} has no built dist/; SKIPPED, not passed`
    : false;

const PREVIEW_BASE = 'preview.hist.test';
const BRANCH_DOMAIN = 'branches.test';
const FEATURE = branchLabel('feature');
const TOKEN = 'p6b-preview-token-0123456789abcdef';
const AUTH = { authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };

let fx;
let memory;
let codeZ; // a code release only the branch selected
let k; // store keys and URL paths of the fixture

const keysOfFixture = () => k;
const json = (key) => memory.get(key).then((got) => JSON.parse(got.body.toString('utf8')));
const hexOf = (digest) => digest.slice('sha256:'.length);

before(async () => {
  memory = createMemoryStore();
  fx = await buildHistoryFixture(memory);
  const previewed = await fx.publisher.preview({ pages: ['home'], requestedBy: 'fixture' });
  assert.equal(previewed.state, 'done', JSON.stringify(previewed));
  // A code release prepared but never promoted live (Z): eligible on the branch only through its
  // older selection.
  await appendFile(path.join(fx.ws, 'styles/styles.css'), '\n/* p6b branch-only frontend Z */\n');
  commitCode(fx.ws, 'frontend Z');
  const prepared = await fx.publisher.prepareCode({ requestedBy: 'fixture' });
  assert.ok(['committed', 'done'].includes(prepared.state), JSON.stringify(prepared));
  codeZ = prepared.codeRelease;
  // A live branch with two selections (frontend Z, then X), served on its label host and on its
  // readable branch-domain host.
  const branches = await createBranchManager({ store: memory, dbPath: fx.dbPath, defaultBranch: 'main' });
  try {
    for (const [n, codeRelease] of [
      [1, codeZ],
      [2, fx.codeX],
    ]) {
      const selected = await branches.select({
        branch: 'feature',
        codeRelease,
        sourceRevision: `git:${String(n).repeat(40)}`,
        requestedBy: 'fixture',
      });
      assert.equal(selected.state, 'done', JSON.stringify(selected));
    }
  } finally {
    branches.close();
  }
  const bref = await json(branchRefKey(FEATURE));
  const newest = await json(selectionKey(FEATURE, bref.selection));
  const ref = await json('refs/live.json');
  const sr = await json(`site-releases/${ref.site_release}.json`);
  const cr = await json(`content-releases/${sr.content_release}.json`);
  const cd = await json(`code-releases/${sr.code_release}.json`);
  const pref = await json('refs/preview.json');
  const psr = await json(`preview/site-releases/${pref.site_release}.json`);
  const pcr = await json(`preview/content-releases/${psr.content_release}.json`);
  const home = cr.entries['/'];
  const phome = pcr.entries['/'];
  const codeFile = Object.keys(cd.files).find((file) => file !== cd.shell);
  k = {
    ref: 'refs/live.json',
    head: `site-releases/${ref.site_release}.json`,
    parent: `site-releases/${sr.parent}.json`,
    cr: `content-releases/${sr.content_release}.json`,
    cd: `code-releases/${sr.code_release}.json`,
    shell: `code/${sr.code_release}/${cd.shell}`,
    body: `blobs/sha256/${hexOf(home.body)}`,
    media: home.media[0],
    codeFile: `code/${sr.code_release}/${codeFile}`,
    pref: 'refs/preview.json',
    phead: `preview/site-releases/${pref.site_release}.json`,
    pcr: `preview/content-releases/${psr.content_release}.json`,
    pbody: `preview/blobs/sha256/${hexOf(phome.body)}`,
    pmedia: phome.media[0],
    markdown: `preview/markdown/sha256/${hexOf(phome.markdown)}`,
    branchRef: branchRefKey(FEATURE),
    selection: selectionKey(FEATURE, bref.selection),
    olderSelection: selectionKey(FEATURE, newest.parent),
    branchCode: `code-releases/${codeZ}.json`,
    hostRecord: branchHostKey('feature'),
    siteJson: 'site.json',
  };
  assert.ok(
    k.media && k.pmedia && codeFile && phome.markdown,
    'the fixture has media, a code file and preview Markdown',
  );
  // Media keys are shared by both channels since the no-copy change (contract §2): the old engine looked for
  // `preview/media/…` and so differs on the "preview media" rows by design.
  assert.ok(k.pmedia.startsWith('media/'), k.pmedia);
  assert.ok(
    newest.parent && (await memory.get(k.hostRecord)).status === 'ok',
    'the branch has two selections and a readable host',
  );
});
after(async () => {
  fx?.publisher.close();
  await cleanupAll();
});

/** Per-key faults over the fixture store; records every GET key. */
function faultyStore(faults, StoreErrorClass, base = memory) {
  const reads = [];
  return {
    reads,
    store: {
      kind: 'faulty',
      async get(key) {
        reads.push(key);
        const fault = faults[key];
        if (fault === 'missing') return { status: 'missing' };
        if (fault?.throw) throw new StoreErrorClass(fault.throw, `injected ${fault.throw}`);
        if (fault?.throwPlain) throw new TypeError(fault.throwPlain);
        // A text fault answers with those bytes whether or not the fixture holds the key.
        if (typeof fault?.text === 'string')
          return { status: 'ok', body: Buffer.from(fault.text), token: '"fault"', contentType: 'application/json' };
        const got = await base.get(key);
        if (got.status !== 'ok' || fault === undefined) return got;
        if (fault === 'tamper') return { ...got, body: Buffer.concat([got.body, Buffer.from(' tampered')]) };
        throw new Error(`unknown fault ${JSON.stringify(fault)}`);
      },
    },
  };
}

function request(port, host, pathName, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathName, method: 'GET', headers: { host, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const HEADERS = [
  'content-type',
  'cache-control',
  'cdn-cache-control',
  'etag',
  'x-foliwake-site',
  'x-robots-tag',
  'retry-after',
  'content-length',
];

/** What a response says: status, the headers above, and the body (text for short text bodies, else a hash). */
function view(res) {
  const type = res.headers['content-type'] ?? '';
  const text = type.startsWith('text/plain') && res.body.length < 400 ? res.body.toString('utf8') : null;
  return {
    status: res.status,
    headers: Object.fromEntries(HEADERS.map((h) => [h, res.headers[h] ?? null])),
    body: text ?? createHash('sha256').update(res.body).digest('hex'),
  };
}

/**
 * One scenario on fresh live and preview listeners built from `mod`: two rounds of the same
 * requests (handler caches carry over between rounds); per request, the response and its GETs.
 */
async function run(mod, StoreErrorClass, faults, base = memory) {
  const { store, reads } = faultyStore(faults, StoreErrorClass, base);
  const logs = [];
  const site = {
    id: SITE,
    store,
    liveHosts: [LIVE_HOST],
    previewBaseHost: PREVIEW_BASE,
    branchHostDomain: BRANCH_DOMAIN,
  };
  const live = mod.createSitesOrigin({ channel: 'live', sites: [site], log: (line) => logs.push(line) });
  const preview = mod.createSitesOrigin({
    channel: 'preview',
    sites: [{ ...site, authToken: TOKEN }],
    log: (line) => logs.push(line),
  });
  await Promise.all([live, preview].map((s) => new Promise((resolve) => s.listen(0, '127.0.0.1', resolve))));
  const results = [];
  const step = async (name, server, host, pathName, headers) => {
    const before = reads.length;
    const res = view(await request(server.address().port, host, pathName, headers));
    results.push({ name, res, reads: reads.slice(before) });
  };
  try {
    for (const round of [1, 2]) {
      await step(`live / #${round}`, live, LIVE_HOST, '/');
      await step(`live /about #${round}`, live, LIVE_HOST, '/about');
      await step(`live /nope #${round}`, live, LIVE_HOST, '/nope');
      await step(`live media #${round}`, live, LIVE_HOST, `/${k.media}`);
      await step(`live code #${round}`, live, LIVE_HOST, `/${k.codeFile}`);
      await step(`live probe #${round}`, live, LIVE_HOST, '/__cache-probe');
      await step(`preview / #${round}`, preview, PREVIEW_BASE, '/', AUTH);
      await step(`preview /about #${round}`, preview, PREVIEW_BASE, '/about', AUTH);
      await step(`preview /index.md #${round}`, preview, PREVIEW_BASE, '/index.md', AUTH);
      await step(`preview /about.md #${round}`, preview, PREVIEW_BASE, '/about.md', AUTH);
      await step(`preview media #${round}`, preview, PREVIEW_BASE, `/${k.pmedia}`, AUTH);
      await step(`preview code #${round}`, preview, PREVIEW_BASE, `/${k.codeFile}`, AUTH);
      await step(`preview branch host #${round}`, preview, `${FEATURE}.${PREVIEW_BASE}`, '/', AUTH);
      await step(
        `preview branch code #${round}`,
        preview,
        `${FEATURE}.${PREVIEW_BASE}`,
        `/code/${codeZ}/styles/styles.css`,
        AUTH,
      );
      await step(`preview branch domain host #${round}`, preview, `feature--${SITE}.${BRANCH_DOMAIN}`, '/', AUTH);
    }
  } finally {
    for (const s of [live, preview]) {
      s.close();
      s.closeAllConnections?.();
    }
  }
  // Log lines without stack frames (their files and line numbers differ between builds by nature).
  return {
    results,
    logs: logs.map((line) =>
      line
        .split('\n')
        .filter((l) => !/^\s+at /.test(l))
        .join('\n'),
    ),
  };
}

const text = (value) => ({ text: typeof value === 'string' ? value : JSON.stringify(value) });
const refTo = (siteRelease) =>
  text({ schema: 'site-ref/1', site: SITE, channel: 'live', generation: 99, site_release: siteRelease });

// Scenarios per matrix row of the origin server.
const SCENARIOS = (k = keysOfFixture()) => ({
  healthy: {},
  // Refs (never cached): missing, not JSON, falsy JSON (treated as no ref), truthy without a valid ID.
  'live ref missing': { [k.ref]: 'missing' },
  'live ref not JSON': { [k.ref]: text('{') },
  'live ref JSON null': { [k.ref]: text('null') },
  'live ref JSON false': { [k.ref]: text('false') },
  'live ref JSON 0': { [k.ref]: text('0') },
  'live ref JSON empty string': { [k.ref]: text('""') },
  'live ref {}': { [k.ref]: text('{}') },
  'live ref 42': { [k.ref]: text('42') },
  'live ref "x"': { [k.ref]: text('"x"') },
  'live ref true': { [k.ref]: text('true') },
  'live ref site_release null': { [k.ref]: refTo(null) },
  'live ref site_release "nope"': { [k.ref]: refTo('nope') },
  'live ref: store unavailable': { [k.ref]: { throw: 'unavailable' } },
  'live ref: non-StoreError': { [k.ref]: { throwPlain: 'socket gone' } },
  // Site releases (cached once parsed, any value).
  'head release missing': { [k.head]: 'missing' },
  'head release not JSON': { [k.head]: text('[') },
  'head release JSON null': { [k.head]: text('null') },
  'head release a JSON number': { [k.head]: text('42') },
  'head release []': { [k.head]: text('[]') },
  'head release: store unavailable': { [k.head]: { throw: 'unavailable' } },
  'parent release missing (chain walk)': { [k.parent]: 'missing' },
  'parent release not JSON (chain walk)': { [k.parent]: text('{') },
  'parent release with a falsy parent id': {
    [k.parent]: text({ site: SITE, parent: '', content_release: 'cr_x', code_release: 'cd_x' }),
  },
  // Content and code releases, shell, body, assets.
  'content release missing': { [k.cr]: 'missing' },
  'content release not JSON': { [k.cr]: text('{"entries":') },
  'content release JSON null': { [k.cr]: text('null') },
  'content release {}': { [k.cr]: text('{}') },
  'content release: store ambiguous': { [k.cr]: { throw: 'ambiguous' } },
  'code release missing': { [k.cd]: 'missing' },
  'code release not JSON': { [k.cd]: text('nope') },
  'code release a JSON number': { [k.cd]: text('7') },
  'code release {}': { [k.cd]: text('{}') },
  'code release: non-StoreError': { [k.cd]: { throwPlain: 'socket gone' } },
  'shell missing': { [k.shell]: 'missing' },
  'shell not JSON': { [k.shell]: text('not json') },
  'shell JSON null': { [k.shell]: text('null') },
  'page body missing': { [k.body]: 'missing' },
  'page body tampered': { [k.body]: 'tamper' },
  'page body: store unavailable': { [k.body]: { throw: 'unavailable' } },
  'media missing': { [k.media]: 'missing' },
  'media: store unavailable': { [k.media]: { throw: 'unavailable' } },
  'code file missing': { [k.codeFile]: 'missing' },
  'code file tampered': { [k.codeFile]: 'tamper' },
  // Preview channel.
  'preview ref missing': { [k.pref]: 'missing' },
  'preview ref not JSON': { [k.pref]: text('{') },
  'preview ref JSON null': { [k.pref]: text('null') },
  'preview ref JSON false': { [k.pref]: text('false') },
  'preview ref {}': { [k.pref]: text('{}') },
  'preview ref site_release "nope"': { [k.pref]: refTo('nope') },
  'preview head release missing': { [k.phead]: 'missing' },
  'preview head release not JSON': { [k.phead]: text('[') },
  'preview content release not JSON': { [k.pcr]: text('{') },
  'preview body tampered': { [k.pbody]: 'tamper' },
  'preview media missing': { [k.pmedia]: 'missing' },
  'preview Markdown missing': { [k.markdown]: 'missing' },
  'preview Markdown tampered': { [k.markdown]: 'tamper' },
  // Branch refs and host records (mutable, never cached).
  'branch ref not JSON': { [k.branchRef]: text('{') },
  'branch ref JSON null': { [k.branchRef]: text('null') },
  'branch ref JSON false': { [k.branchRef]: text('false') },
  'branch ref retired': { [k.branchRef]: text({ branch: 'feature', retired: true }) },
  'branch ref of another label': { [k.branchRef]: text({ branch: 'other', selection: null }) },
  'branch ref: store unavailable': { [k.branchRef]: { throw: 'unavailable' } },
  'newest selection missing': { [k.selection]: 'missing' },
  'newest selection not JSON': { [k.selection]: text('{') },
  'newest selection JSON null': { [k.selection]: text('null') },
  'older selection missing': { [k.olderSelection]: 'missing' },
  'older selection: store unavailable': { [k.olderSelection]: { throw: 'unavailable' } },
  'branch code release not JSON': { [k.branchCode]: text('[') },
  'branch host record not JSON': { [k.hostRecord]: text('{') },
  'branch host record JSON null': { [k.hostRecord]: text('null') },
  'branch host record: store unavailable': { [k.hostRecord]: { throw: 'unavailable' } },
  // Everything at once on the live side, for the request counts of a broken chain.
  'live ref and head release both broken': { [k.ref]: text('{'), [k.head]: text('[') },
});

// What the new origin answers on the "preview media" rows (statuses, then reads by fixture key), per scenario.
const PREVIEW_MEDIA_HEALTHY = '200:pref+pmedia | 200:pmedia';
const PREVIEW_MEDIA_ROWS = {
  'preview ref missing': '404:pref | 404:pref',
  'preview ref not JSON': '503:pref | 503:pref',
  'preview ref JSON null': '404:pref | 404:pref',
  'preview ref JSON false': '404:pref | 404:pref',
  'preview ref {}': '404:pref | 404:pref',
  'preview ref site_release "nope"': '503:pref | 503:pref',
  'preview head release missing': '503:pref+phead | 503:pref+phead',
  'preview head release not JSON': '503:pref+phead | 503:pref+phead',
  'preview content release not JSON': '503:pref+pcr | 503:pref+pcr',
  'preview media missing': '503:pref+pmedia | 503:pmedia',
};

// The fixture as an older engine left it: the current preview, in its place in the chain, lists its media
// under `preview/media/…` with the bytes there (a copy of the fixture store; the fixture is not changed).
async function legacyLayout() {
  const store = createMemoryStore();
  for (const key of memory.keys()) {
    const object = await memory.get(key);
    await store.putCreateOnly(key, object.body, object.contentType);
  }
  const read = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
  const ref = await read(k.pref);
  const sr = await read(k.phead);
  const cr = await read(k.pcr);
  const entries = {};
  for (const [entryPath, entry] of Object.entries(cr.entries)) {
    for (const key of entry.media) {
      const object = await store.get(key);
      await store.putCreateOnly(`preview/${key}`, object.body, object.contentType);
    }
    entries[entryPath] = { ...entry, media: entry.media.map((key) => `preview/${key}`) };
  }
  const oldCr = contentReleaseRecord(entries, cr.html_contract);
  const pcr = `preview/content-releases/${contentReleaseId(oldCr)}.json`;
  await store.putCreateOnly(pcr, canonicalBytes(oldCr), 'application/json');
  const srId = newSiteReleaseId();
  const phead = `preview/site-releases/${srId}.json`;
  const oldSr = { ...sr, content_release: contentReleaseId(oldCr) };
  await store.putCreateOnly(phead, canonicalBytes(oldSr), 'application/json');
  const { token } = await store.get(k.pref);
  const newRef = canonicalBytes({ ...ref, generation: ref.generation + 1, site_release: srId });
  assert.equal((await store.putIfMatch(k.pref, newRef, token, 'application/json')).status, 'ok');
  return { store, keys: { ...k, phead, pcr, pmedia: `preview/${k.pmedia}` } };
}

const DAMAGED_CODE = ['code release a JSON number', 'code release {}'];

describe('origin server through the raw reader: expected behaviour per matrix row', () => {
  const runNew = (name) => run(current, CurrentStoreError, SCENARIOS()[name]);
  const at = ({ results }, name) => results.find((r) => r.name === name);

  test('healthy: pages, Markdown and assets answer 200; records are read once, the ref on every request', async () => {
    const out = await runNew('healthy');
    for (const name of [
      'live /',
      'live /about',
      'live media',
      'live code',
      'preview /',
      'preview /index.md',
      'preview media',
      'preview code',
    ]) {
      assert.equal(at(out, `${name} #1`).res.status, 200, name);
      assert.equal(at(out, `${name} #2`).res.status, 200, name);
    }
    const second = at(out, 'live / #2').reads;
    assert.deepEqual(second, [k.ref], 'warm page: only the ref (records, shell and body come from the caches)');
    assert.equal(at(out, 'live / #1').reads.filter((key) => key === k.ref).length, 1);
  });

  for (const name of [
    'live ref missing',
    'live ref JSON null',
    'live ref JSON false',
    'live ref JSON 0',
    'live ref JSON empty string',
  ]) {
    test(`${name}: treated as no ref — 404 "not published yet", nothing else read`, async () => {
      const out = await runNew(name);
      for (const round of [1, 2]) {
        const page = at(out, `live / #${round}`);
        assert.equal(page.res.status, 404);
        assert.match(page.res.body, /No live site has been published yet/);
        assert.ok(!page.reads.some((key) => key.startsWith('site-releases/')), page.reads.join());
      }
    });
  }

  for (const name of ['preview ref missing', 'preview ref JSON null', 'preview ref JSON false']) {
    test(`${name}: preview page and Markdown answer 404 "not published yet"`, async () => {
      const out = await runNew(name);
      assert.equal(at(out, 'preview / #1').res.status, 404);
      assert.equal(at(out, 'preview /index.md #1').res.status, 404);
    });
  }

  for (const name of [
    'live ref not JSON',
    'preview ref not JSON',
    'head release not JSON',
    'content release not JSON',
    'code release not JSON',
    ...DAMAGED_CODE,
  ]) {
    test(`${name}: 503 on every request and a fresh read each time`, async () => {
      const out = await runNew(name);
      const page = name.startsWith('preview') ? 'preview /' : 'live /';
      for (const round of [1, 2]) assert.equal(at(out, `${page} #${round}`).res.status, 503, `${page} #${round}`);
      const broken = Object.keys(SCENARIOS()[name])[0];
      assert.ok(at(out, `${page} #2`).reads.includes(broken), `${broken} is read again`);
    });
  }

  test('a null head release is cached and both requests fail the same way', async () => {
    const out = await runNew('head release JSON null');
    assert.equal(at(out, 'live / #1').res.status, 500);
    assert.equal(at(out, 'live / #2').res.status, 500);
    assert.ok(!at(out, 'live / #2').reads.includes(k.head), 'the parsed null is served from the cache');
  });

  test('both branch hosts read selections once and the branch ref on every request', async () => {
    const out = await runNew('healthy');
    for (const name of ['preview branch host', 'preview branch code', 'preview branch domain host'])
      assert.equal(at(out, `${name} #1`).res.status, 200, name);
    const first = [...at(out, 'preview branch host #1').reads, ...at(out, 'preview branch code #1').reads];
    assert.ok(first.includes(k.selection) && first.includes(k.olderSelection), first.join());
    const second = [...at(out, 'preview branch host #2').reads, ...at(out, 'preview branch code #2').reads];
    assert.ok(!second.includes(k.selection) && !second.includes(k.olderSelection), second.join());
  });

  test('the branch-only code file is eligible only through the older selection', async () => {
    const out = await runNew('older selection missing');
    for (const round of [1, 2])
      assert.notEqual(at(out, `preview branch code #${round}`).res.status, 200, `round ${round}`);
    assert.equal(at(out, 'preview code #1').res.status, 200, 'live code is unaffected');
  });

  // The rows the no-copy change alters (the old/new comparison of the shared layout leaves them out): the
  // preview lists its media at the shared key, and the preview origin reads that key once its chain lists it.
  // Every scenario, both rounds: status and the reads, named by their fixture key.
  test('preview media: the shared key the preview lists, in every scenario and round', async () => {
    const names = new Map(Object.entries(k).map(([name, key]) => [key, name]));
    const named = (reads) => reads.map((key) => names.get(key) ?? key).join('+');
    for (const name of Object.keys(SCENARIOS())) {
      const out = await runNew(name);
      const rows = [1, 2].map((round) => at(out, `preview media #${round}`));
      const seen = rows.map((row) => `${row.res.status}:${named(row.reads)}`).join(' | ');
      assert.equal(seen, PREVIEW_MEDIA_ROWS[name] ?? PREVIEW_MEDIA_HEALTHY, name);
    }
  });

  test('an older preview (preview/media keys): the preview origin reads the key it lists', async () => {
    const legacy = await legacyLayout();
    const out = await run(current, CurrentStoreError, {}, legacy.store);
    for (const round of [1, 2]) {
      const row = at(out, `preview media #${round}`);
      assert.equal(row.res.status, 200, `round ${round}`);
      assert.equal(row.reads.at(-1), legacy.keys.pmedia, `round ${round}: the preview/ copy is read`);
    }
  });

  test('store failures: a StoreError is 503, any other error 500', async () => {
    assert.equal(at(await runNew('live ref: store unavailable'), 'live / #1').res.status, 503);
    assert.equal(at(await runNew('content release: store ambiguous'), 'live / #1').res.status, 503);
    assert.equal(at(await runNew('live ref: non-StoreError'), 'live / #1').res.status, 500);
    assert.equal(at(await runNew('code release: non-StoreError'), 'live / #1').res.status, 500);
  });
});

// Preview media on the shared layout differ by design. The old origin looks under `preview/media/…`.
// The "preview media" test above checks those rows separately.
const isChangedRow = (result) => /^preview media #/.test(result.name);
const mentionsPreviewMedia = (line) => line.includes(k.pmedia.slice('media/'.length));

function unchangedPart({ results, logs }) {
  return { results: results.filter((r) => !isChangedRow(r)), logs: logs.filter((l) => !mentionsPreviewMedia(l)) };
}

async function oldEngine() {
  const origin = await import(pathToFileURL(path.join(OLD, 'dist', 'origin', 'server.js')).href);
  const errors = await import(pathToFileURL(path.join(OLD, 'dist', 'store', 'errors.js')).href);
  return { origin, StoreError: errors.StoreError };
}

// Changed by design on both layouts. A code record with the wrong hash now fails before caching,
// just like invalid JSON. Compare every response and GET against that failure, adjusting only its log message.
async function expectedOrigin(old, name, faults, store) {
  const before = await run(old.origin, old.StoreError, faults, store);
  if (!DAMAGED_CODE.includes(name)) return before;
  const invalid = await run(old.origin, old.StoreError, SCENARIOS()['code release not JSON'], store);
  const reason = `${k.cd}: the record does not hash to its ID (including site_settings)`;
  const logs = invalid.logs.map((line) => line.replace(`record ${k.cd} is not valid JSON`, reason));
  assert.ok(
    logs.some((line) => line.includes(reason)),
    name,
  );
  const results = invalid.results.map((row, index) => (row.reads.includes(k.cd) ? row : before.results[index]));
  return { results, logs };
}

describe('origin server: compare HTTP, logs and GETs per request', { skip: oldSkip }, () => {
  test('every scenario on the layout the old engine wrote, including damaged code', async () => {
    const old = await oldEngine();
    const legacy = await legacyLayout();
    for (const [name, faults] of Object.entries(SCENARIOS(legacy.keys))) {
      const before = await expectedOrigin(old, name, faults, legacy.store);
      const after = await run(current, CurrentStoreError, faults, legacy.store);
      assert.deepEqual(after, before, name);
    }
  });

  test('every scenario on the shared layout, accounting for damaged code and preview media', async () => {
    const old = await oldEngine();
    const sharedMedia = [];
    for (const [name, faults] of Object.entries(SCENARIOS())) {
      const before = await expectedOrigin(old, name, faults);
      const after = await run(current, CurrentStoreError, faults);
      assert.deepEqual(unchangedPart(after), unchangedPart(before), name);
      for (const round of [1, 2]) {
        const row = (out) => out.results.find((r) => r.name === `preview media #${round}`);
        const label = `${name}, round ${round}: the old origin does not find shared preview media`;
        if (row(after).res.status === 200) sharedMedia.push({ label, status: row(before).res.status });
      }
    }
    // Check the old media layout after comparing all other rows, even with a newer reference build.
    for (const { label, status } of sharedMedia) assert.notEqual(status, 200, label);
  });
});
