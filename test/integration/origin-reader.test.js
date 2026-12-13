// The origin server reads through the package's raw reader. Per row of the
// reader matrix ("Origin server"), the new listeners answer
// exactly what the old ones did — HTTP status, headers, body and the store GETs per request — across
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
    for (const [n, codeRelease] of [[1, codeZ], [2, fx.codeX]]) {
      const selected = await branches.select({ branch: 'feature', codeRelease, sourceRevision: `git:${String(n).repeat(40)}`, requestedBy: 'fixture' });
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
  assert.ok(k.media && k.pmedia && codeFile && phome.markdown, 'the fixture has media, a code file and preview Markdown');
  // Media keys are shared by both channels since the no-copy change (contract §2): the old engine looked for
  // `preview/media/…` and so differs on the "preview media" rows by design.
  assert.ok(k.pmedia.startsWith('media/'), k.pmedia);
  assert.ok(newest.parent && (await memory.get(k.hostRecord)).status === 'ok', 'the branch has two selections and a readable host');
});
after(async () => {
  fx?.publisher.close();
  await cleanupAll();
});

/** Per-key faults over the fixture store; records every GET key. */
function faultyStore(faults, StoreErrorClass) {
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
        if (typeof fault?.text === 'string') return { status: 'ok', body: Buffer.from(fault.text), token: '"fault"', contentType: 'application/json' };
        const got = await memory.get(key);
        if (got.status !== 'ok' || fault === undefined) return got;
        if (fault === 'tamper') return { ...got, body: Buffer.concat([got.body, Buffer.from(' tampered')]) };
        throw new Error(`unknown fault ${JSON.stringify(fault)}`);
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

const HEADERS = ['content-type', 'cache-control', 'cdn-cache-control', 'etag', 'x-foliwake-site', 'x-robots-tag', 'retry-after', 'content-length'];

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
async function run(mod, StoreErrorClass, faults) {
  const { store, reads } = faultyStore(faults, StoreErrorClass);
  const logs = [];
  const site = { id: SITE, store, liveHosts: [LIVE_HOST], previewBaseHost: PREVIEW_BASE, branchHostDomain: BRANCH_DOMAIN };
  const live = mod.createSitesOrigin({ channel: 'live', sites: [site], log: (line) => logs.push(line) });
  const preview = mod.createSitesOrigin({ channel: 'preview', sites: [{ ...site, authToken: TOKEN }], log: (line) => logs.push(line) });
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
      await step(`preview branch code #${round}`, preview, `${FEATURE}.${PREVIEW_BASE}`, `/code/${codeZ}/styles/styles.css`, AUTH);
      await step(`preview branch domain host #${round}`, preview, `feature--${SITE}.${BRANCH_DOMAIN}`, '/', AUTH);
    }
  } finally {
    for (const s of [live, preview]) {
      s.close();
      s.closeAllConnections?.();
    }
  }
  // Log lines without stack frames (their files and line numbers differ between builds by nature).
  return { results, logs: logs.map((line) => line.split('\n').filter((l) => !/^\s+at /.test(l)).join('\n')) };
}

const text = (value) => ({ text: typeof value === 'string' ? value : JSON.stringify(value) });
const refTo = (siteRelease) => text({ schema: 'site-ref/1', site: SITE, channel: 'live', generation: 99, site_release: siteRelease });

// Scenarios per matrix row of the origin server.
const SCENARIOS = () => ({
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
  'parent release with a falsy parent id': { [k.parent]: text({ site: SITE, parent: '', content_release: 'cr_x', code_release: 'cd_x' }) },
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

describe('origin server through the raw reader: expected behaviour per matrix row', () => {
  const runNew = (name) => run(current, CurrentStoreError, SCENARIOS()[name]);
  const at = ({ results }, name) => results.find((r) => r.name === name);

  test('healthy: pages, Markdown and assets answer 200; records are read once, the ref on every request', async () => {
    const out = await runNew('healthy');
    for (const name of ['live /', 'live /about', 'live media', 'live code', 'preview /', 'preview /index.md', 'preview media', 'preview code']) {
      assert.equal(at(out, `${name} #1`).res.status, 200, name);
      assert.equal(at(out, `${name} #2`).res.status, 200, name);
    }
    const second = at(out, 'live / #2').reads;
    assert.deepEqual(second, [k.ref], 'warm page: only the ref (records, shell and body come from the caches)');
    assert.equal(at(out, 'live / #1').reads.filter((key) => key === k.ref).length, 1);
  });

  for (const name of ['live ref missing', 'live ref JSON null', 'live ref JSON false', 'live ref JSON 0', 'live ref JSON empty string']) {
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

  for (const name of ['live ref not JSON', 'preview ref not JSON', 'head release not JSON', 'content release not JSON', 'code release not JSON']) {
    test(`${name}: 503 on every request, re-read each time (missing and invalid records are never cached)`, async () => {
      const out = await runNew(name);
      const page = name.startsWith('preview') ? 'preview /' : 'live /';
      for (const round of [1, 2]) assert.equal(at(out, `${page} #${round}`).res.status, 503, `${page} #${round}`);
      const broken = Object.keys(SCENARIOS()[name])[0];
      assert.ok(at(out, `${page} #2`).reads.includes(broken), `${broken} is read again`);
    });
  }

  test('a record that parses (JSON null) is cached: the head release is read once, every page then fails the same way', async () => {
    const out = await runNew('head release JSON null');
    assert.equal(at(out, 'live / #1').res.status, 500);
    assert.equal(at(out, 'live / #2').res.status, 500);
    assert.ok(!at(out, 'live / #2').reads.includes(k.head), 'the parsed null is served from the cache');
  });

  test('branch: the label host and the branch-domain host serve the branch; selections are read once, its ref on every request', async () => {
    const out = await runNew('healthy');
    for (const name of ['preview branch host', 'preview branch code', 'preview branch domain host']) assert.equal(at(out, `${name} #1`).res.status, 200, name);
    const first = [...at(out, 'preview branch host #1').reads, ...at(out, 'preview branch code #1').reads];
    assert.ok(first.includes(k.selection) && first.includes(k.olderSelection), first.join());
    const second = [...at(out, 'preview branch host #2').reads, ...at(out, 'preview branch code #2').reads];
    assert.ok(!second.includes(k.selection) && !second.includes(k.olderSelection), second.join());
  });

  test('the branch-only code file is eligible only through the older selection', async () => {
    const out = await runNew('older selection missing');
    for (const round of [1, 2]) assert.notEqual(at(out, `preview branch code #${round}`).res.status, 200, `round ${round}`);
    assert.equal(at(out, 'preview code #1').res.status, 200, 'live code is unaffected');
  });

  // The rows the no-copy change alters (the old/new comparison below leaves them out): the preview lists
  // its media at the shared key, and the preview origin reads that key only once its chain lists it.
  test('preview media: the shared key the preview lists; a broken preview chain is 404 or 503', async () => {
    const expected = {
      healthy: 200,
      'preview ref missing': 404,
      'preview ref not JSON': 503,
      'preview ref JSON null': 404,
      'preview ref {}': 404,
      'preview head release missing': 503,
      'preview content release not JSON': 503,
      'preview media missing': 503,
    };
    for (const [name, status] of Object.entries(expected)) {
      const out = await runNew(name);
      for (const round of [1, 2]) {
        const row = at(out, `preview media #${round}`);
        if (round === 1 || status === 200) assert.equal(row.res.status, status, `${name}, round ${round}`);
        assert.ok(!row.reads.some((key) => key.startsWith('preview/media/')), `${name}: no preview/media read`);
        if (status !== 404) assert.ok(row.reads.length > 0, `${name}: the chain or the object was read`);
      }
    }
    const healthy = at(await runNew('healthy'), 'preview media #1');
    assert.equal(healthy.reads.at(-1), k.pmedia, 'the shared object is what is read');
  });

  test('store failures: a StoreError is 503, any other error 500', async () => {
    assert.equal(at(await runNew('live ref: store unavailable'), 'live / #1').res.status, 503);
    assert.equal(at(await runNew('content release: store ambiguous'), 'live / #1').res.status, 503);
    assert.equal(at(await runNew('live ref: non-StoreError'), 'live / #1').res.status, 500);
    assert.equal(at(await runNew('code release: non-StoreError'), 'live / #1').res.status, 500);
  });
});

// Rows the no-copy change (contract §2) alters by design: preview media are listed and stored at their shared
// key, which the old origin never looks for on preview (it reads `preview/media/…`). Everything else is equal.
// The expectations of the new rows are the "preview media" test above.
const isChangedRow = (result) => /^preview media #/.test(result.name);
const mentionsPreviewMedia = (line) => line.includes(k.pmedia.slice('media/'.length));

function unchangedPart({ results, logs }) {
  return { results: results.filter((r) => !isChangedRow(r)), logs: logs.filter((l) => !mentionsPreviewMedia(l)) };
}

describe('origin server: old and new are identical per matrix row (HTTP, logs and GETs per request)', { skip: oldSkip }, () => {
  test('every scenario', async () => {
    const oldOrigin = await import(pathToFileURL(path.join(OLD, 'dist', 'origin', 'server.js')).href);
    const { StoreError: OldStoreError } = await import(pathToFileURL(path.join(OLD, 'dist', 'store', 'errors.js')).href);
    for (const [name, faults] of Object.entries(SCENARIOS())) {
      const before = await run(oldOrigin, OldStoreError, faults);
      const after = await run(current, CurrentStoreError, faults);
      assert.deepEqual(unchangedPart(after), unchangedPart(before), name);
    }
  });

  test('the changed rows: the new origin serves shared preview media, the old one does not find them', async () => {
    const oldOrigin = await import(pathToFileURL(path.join(OLD, 'dist', 'origin', 'server.js')).href);
    const oldErrors = pathToFileURL(path.join(OLD, 'dist', 'store', 'errors.js')).href;
    const { StoreError: OldStoreError } = await import(oldErrors);
    const before = await run(oldOrigin, OldStoreError, {});
    const after = await run(current, CurrentStoreError, {});
    for (const round of [1, 2]) {
      const name = `preview media #${round}`;
      assert.equal(after.results.find((r) => r.name === name).res.status, 200, `${name}: new`);
      assert.notEqual(before.results.find((r) => r.name === name).res.status, 200, `${name}: old`);
    }
  });
});
