// Host routing and site-scoped preview on shared live/preview listeners.
// Two synthetic sites A/B with the same /help path and the same branch names
// but different text and code, each with its own memory store, publisher and
// branch manager. Requests use node:http with explicit Host headers, so no
// *.localhost DNS is needed.
import assert from 'node:assert/strict';
import http from 'node:http';
import { connect } from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { assertSitesBindAllowed, createSitesOrigin, normalizeHost, startSitesOrigin } from '@foliwake/origin/server';
import { UNSERVED_CODE_FILES } from '@foliwake/origin/asset-urls';
import { createPublisher } from '../../dist/publish/index.js';
import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { putImmutable } from '../../dist/store/immutable.js';
import { createWorkspace } from './helpers.js';

const TOKENS = { a: 'site-a-preview-token-0123456789abcdef', b: 'site-b-preview-token-0123456789abcdef' };
const auth = (id) => ({ Authorization: `Basic ${Buffer.from(`preview:${TOKENS[id]}`).toString('base64')}` });
const REV = (n) => `git:${String(n).repeat(40).slice(0, 40)}`;
const TEXT = { a: 'Site A is here to help', b: 'Site B is here to help' };
const DRAFT = { a: 'Site A draft help', b: 'Site B draft help' };

function request(port, pathname, { host, headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { ...(host === undefined ? {} : { host }), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Raw request, for request lines node:http would not send as given.
function rawRequest(port, lines) {
  return new Promise((resolve, reject) => {
    const conn = connect(port, '127.0.0.1', () => conn.end(`${lines.join('\r\n')}\r\n\r\n`));
    const chunks = [];
    conn.on('data', (c) => chunks.push(c));
    conn.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1]), text });
    });
    conn.on('error', reject);
  });
}

const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];
const assetUrlsIn = (html) => {
  const urls = new Set();
  for (const m of html.matchAll(/(?:src|href)="(\/(?:media|code)\/[^"]+)"/g)) urls.add(m[1]);
  for (const m of html.matchAll(/srcset="([^"]+)"/g)) for (const c of m[1].split(',')) urls.add(c.trim().split(/\s+/)[0]);
  return [...urls];
};

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

async function liveCodeOf(store) {
  return (await readJson(store, `site-releases/${(await readJson(store, 'refs/live.json')).site_release}.json`)).code_release;
}

// A prepared (never promoted) code release derived from `baseCd` with a marker.
async function prepareVariant(store, baseCd, marker) {
  const base = await readJson(store, `code-releases/${baseCd}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) files.set(file, (await store.get(`code/${baseCd}/${file}`)).body);
  files.set('styles/styles.css', Buffer.concat([files.get('styles/styles.css'), Buffer.from(`\n/* ${marker} */\n`)]));
  const digests = {};
  for (const file of [...files.keys()].sort()) digests[file] = digestBytes(files.get(file));
  const record = { ...base, files: digests };
  const id = `cd_${hexOf(digestRecord(record))}`;
  for (const [file, bytes] of files) await putImmutable(store, `code/${id}/${file}`, bytes, 'application/octet-stream');
  await putImmutable(store, `code-releases/${id}.json`, canonicalBytes(record), 'application/json');
  return id;
}

// The URLs of every file of a code release that the origin serves (not the record, not access or site files).
function servedCodeUrls(keys, codeReleaseId) {
  const prefix = `code/${codeReleaseId}/`;
  const isServed = (key) => key.startsWith(prefix) && !UNSERVED_CODE_FILES.includes(key.slice(prefix.length));
  return keys.filter(isServed).map((key) => `/${key}`);
}

// Copies objects byte for byte from one bucket to another under the same keys.
async function copyObjects(from, to, keys) {
  for (const key of keys) {
    const result = await from.get(key);
    assert.equal(result.status, 'ok', key);
    await to.putCreateOnly(key, result.body, result.contentType);
  }
}

async function createSite(id, pages) {
  const workspace = await createWorkspace();
  await workspace.replace('content/help.md', 'We are here to help', TEXT[id]);
  await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* site ${id} */\n`);
  await workspace.commit(`Site ${id}`);
  const store = createMemoryStore();
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: id, settleDelayMs: 5 });
  for (const result of [await publisher.init({ requestedBy: 'test' }), await publisher.publish({ pages, requestedBy: 'test' })]) {
    assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  }
  const branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
  return {
    id,
    workspace,
    store,
    publisher,
    branches,
    liveHost: `${id}.localhost`,
    previewHost: `preview.${id}.localhost`,
    close: async () => {
      publisher.close();
      branches.close();
      await workspace.remove();
    },
  };
}

const originSite = (s, extra = {}) => ({ id: s.id, store: s.store, liveHosts: [s.liveHost], previewBaseHost: s.previewHost, defaultBranch: 'main', ...extra });

async function listen(channel, sites) {
  const server = await startSitesOrigin({ channel, port: 0, sites, log() {} });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

function assertNoStore404(res, what) {
  assert.equal(res.status, 404, what);
  assert.match(res.headers['cache-control'], /no-store/, what);
  assert.equal(res.headers['x-foliwake-site'], undefined, `${what}: no site answered`);
}

describe('multi-site routing', () => {
  const site = {};
  const cd = {};
  let live;
  let preview;
  let draftMedia; // A's preview-only media URLs

  before(async () => {
    site.a = await createSite('a', ['home', 'help']);
    site.b = await createSite('b', ['help', 'questions']);
    for (const s of [site.a, site.b]) {
      cd[s.id] = { live: await liveCodeOf(s.store) };
      assert.equal((await s.branches.bootstrap({ requestedBy: 'test' })).state, 'done');
      cd[s.id].feature = await prepareVariant(s.store, cd[s.id].live, `feature of ${s.id}`);
      assert.equal((await s.branches.select({ branch: 'feature/hero', codeRelease: cd[s.id].feature, sourceRevision: REV(1), requestedBy: 'test' })).state, 'done');
      await s.workspace.replace('content/help.md', TEXT[s.id], DRAFT[s.id]);
      assert.equal((await s.publisher.preview({ pages: ['help'], requestedBy: 'test' })).state, 'done');
    }
    assert.notEqual(cd.a.live, cd.b.live, 'the two sites run different code');
    assert.notEqual(cd.a.feature, cd.b.feature);
    // A draft-only image on A.
    await site.a.workspace.write('content/images/draft.jpg', await sharp(site.a.workspace.file('content/images/road.jpg')).flop().jpeg().toBuffer());
    await site.a.workspace.replace('content/index.md', 'src: ./images/road.jpg', 'src: ./images/draft.jpg');
    assert.equal((await site.a.publisher.preview({ pages: ['home', 'help'], requestedBy: 'test' })).state, 'done');

    const sites = [originSite(site.a, { authToken: TOKENS.a }), originSite(site.b, { authToken: TOKENS.b })];
    live = await listen('live', sites.map(({ authToken, ...rest }) => rest));
    preview = await listen('preview', sites);
    const draftHome = await request(preview.port, '/', { host: site.a.previewHost, headers: auth('a') });
    draftMedia = assetUrlsIn(draftHome.text).filter((u) => u.startsWith('/media/'));
    assert.ok(draftMedia.length > 0, 'A preview home references draft media');
  });

  after(async () => {
    await live?.close();
    await preview?.close();
    for (const s of Object.values(site)) await s.close();
  });

  test('host normalization', () => {
    assert.equal(normalizeHost('A.LocalHost:8080'), 'a.localhost');
    assert.equal(normalizeHost('a.localhost.'), 'a.localhost');
    assert.equal(normalizeHost('a.localhost.:80'), 'a.localhost');
    assert.equal(normalizeHost('a.localhost:'), 'a.localhost');
    assert.equal(normalizeHost('[::1]:8080'), '[::1]');
    for (const bad of [undefined, '', ':80', 'a..localhost', 'a.localhost..', 'a b', 'a_b.localhost', 'a.localhost:abc', 'a.localhost:123456', 'a.localhost:70000', '[zz]', '[127.0.0.1]', 'user@a.localhost', '-a.localhost']) {
      assert.equal(normalizeHost(bad), null, JSON.stringify(bad));
    }
  });

  test('the live listener routes by Host to each site’s committed pair', async () => {
    for (const s of [site.a, site.b]) {
      for (const host of [s.liveHost, `${s.liveHost}:${live.port}`, `${s.liveHost.toUpperCase()}.:${live.port}`]) {
        const res = await request(live.port, '/help', { host });
        assert.equal(res.status, 200, host);
        assert.equal(res.headers['x-foliwake-site'], s.id, host);
        assert.match(res.text, new RegExp(TEXT[s.id]), host);
        assert.match(res.text, /data-env="live"/);
        assert.doesNotMatch(res.text, /draft help/);
        assert.deepEqual(codeIdsIn(res.text), [cd[s.id].live]);
        assert.match(res.headers['cache-tag'], new RegExp(`^fw:${s.id}:mutable,`));
      }
    }
    // Pages exist per site only.
    assert.equal((await request(live.port, '/questions', { host: site.a.liveHost })).status, 404);
    assert.equal((await request(live.port, '/questions', { host: site.b.liveHost })).status, 200);
    assert.equal((await request(live.port, '/', { host: site.b.liveHost })).status, 404);
  });

  test('unknown hosts get 404 no-store with no fallback; malformed hosts 400', async () => {
    for (const host of ['c.localhost', 'localhost', `127.0.0.1:${live.port}`, '[::1]', 'www.a.localhost', 'a.localhost.evil', site.a.previewHost]) {
      const res = await request(live.port, '/help', { host });
      assertNoStore404(res, host);
      assert.doesNotMatch(res.text, /here to help/);
    }
    for (const host of ['a..localhost', 'a.localhost:abc', 'a b', '[zz]:80']) {
      const res = await request(live.port, '/help', { host });
      assert.equal(res.status, 400, host);
      assert.equal(res.headers['cache-control'], 'no-store', host);
      assert.equal(res.headers['x-foliwake-site'], undefined);
    }
    // Absolute-form target naming another site: refused, not resolved.
    const absolute = await rawRequest(live.port, [`GET http://${site.b.liveHost}/help HTTP/1.1`, `Host: ${site.a.liveHost}`, 'Connection: close']);
    assert.equal(absolute.status, 400);
    assert.doesNotMatch(absolute.text, /here to help/);
  });

  test('forwarded-host and client site headers are ignored', async () => {
    const forged = { 'X-Forwarded-Host': site.b.liveHost, 'X-Foliwake-Site': 'b', 'X-Site': 'b', Forwarded: `host=${site.b.liveHost}` };
    const res = await request(live.port, '/help', { host: site.a.liveHost, headers: forged });
    assert.equal(res.headers['x-foliwake-site'], 'a');
    assert.match(res.text, new RegExp(TEXT.a));
    assertNoStore404(await request(live.port, '/help', { host: 'unknown.localhost', headers: forged }), 'unknown host with forged headers');
  });

  test('preview hosts and branch hosts are unknown on the live listener', async () => {
    for (const s of [site.a, site.b]) {
      for (const host of [s.previewHost, `${branchLabel('feature/hero')}.${s.previewHost}`, `${branchLabel('main')}.${s.previewHost}`]) {
        for (const url of ['/help', `/code/${cd[s.id].feature}/styles/styles.css`]) {
          assertNoStore404(await request(live.port, url, { host, headers: auth(s.id) }), `${host} ${url}`);
        }
      }
      // Draft or branch code cannot be selected on a live host by query or header either.
      const res = await request(live.port, `/help?branch=feature/hero&preview=1`, { host: s.liveHost, headers: { 'X-Preview-Branch': 'feature/hero', ...auth(s.id) } });
      assert.equal(res.status, 200);
      assert.deepEqual(codeIdsIn(res.text), [cd[s.id].live]);
      assert.doesNotMatch(res.text, /draft help/);
    }
  });

  // The plain preview base host is the author review view
  // (preview content + the code of the preview site release, no branch); branch code,
  // main included, only on `<label>.<previewBaseHost>`.
  test('branch preview per site: same branch names, own draft content and code', async () => {
    for (const s of [site.a, site.b]) {
      const cases = [
        [s.previewHost, cd[s.id].live, undefined],
        [`${s.previewHost}:${preview.port}`, cd[s.id].live, undefined],
        [`${branchLabel('main')}.${s.previewHost}`, cd[s.id].live, 'main'],
        [`${branchLabel('feature/hero')}.${s.previewHost}`, cd[s.id].feature, 'feature/hero'],
      ];
      for (const [host, code, branch] of cases) {
        const res = await request(preview.port, '/help', { host, headers: auth(s.id) });
        assert.equal(res.status, 200, host);
        assert.equal(res.headers['x-foliwake-site'], s.id);
        assert.equal(res.headers['x-preview-branch'], branch, host);
        assert.equal(res.headers['x-code-release'], code, host);
        assert.equal(res.headers['cache-control'], 'no-store, private');
        assert.equal(res.headers['x-robots-tag'], 'noindex');
        assert.match(res.text, new RegExp(DRAFT[s.id]), host);
        assert.deepEqual(codeIdsIn(res.text), [code], host);
        for (const url of assetUrlsIn(res.text).filter((u) => u.startsWith('/code/'))) {
          assert.equal((await request(preview.port, url, { host, headers: auth(s.id) })).status, 200, `${host} ${url}`);
        }
      }
      // Unknown branch label: that site's protected diagnostics, never main.
      const unknown = await request(preview.port, '/help', { host: `${branchLabel('never')}.${s.previewHost}`, headers: auth(s.id) });
      assert.equal(unknown.status, 404);
      assert.match(unknown.text, /Unknown branch preview/);
      assert.equal(unknown.headers['x-foliwake-site'], s.id);
      // Two labels under the base host, or a live host on the preview listener: unknown host.
      for (const host of [`x.${branchLabel('main')}.${s.previewHost}`, s.liveHost, `preview.${s.id}.localhost.evil`]) {
        const res = await request(preview.port, '/help', { host, headers: auth(s.id) });
        assert.equal(res.status, 404, host);
        assert.equal(res.headers['x-foliwake-site'], undefined, host);
        assert.equal(res.headers['cache-control'], 'no-store, private');
      }
    }
  });

  test('each preview token protects only its own site', async () => {
    const featureA = `${branchLabel('feature/hero')}.${site.a.previewHost}`;
    for (const [host, url] of [[site.a.previewHost, '/help'], [featureA, '/help'], [featureA, `/code/${cd.a.feature}/styles/styles.css`], [`${branchLabel('never')}.${site.a.previewHost}`, '/help'], [site.a.previewHost, draftMedia[0]]]) {
      for (const headers of [{}, auth('b')]) {
        const res = await request(preview.port, url, { host, headers });
        assert.equal(res.status, 401, `${host} ${url} ${JSON.stringify(headers)}`);
        assert.equal(res.headers['x-foliwake-site'], 'a');
        assert.equal(res.headers['cache-control'], 'no-store, private');
        assert.doesNotMatch(res.text, /help|Unknown branch/i);
      }
      assert.notEqual((await request(preview.port, url, { host, headers: auth('a') })).status, 401);
    }
    assert.equal((await request(preview.port, '/help', { host: site.b.previewHost, headers: auth('a') })).status, 401);
    assert.equal((await request(preview.port, '/help', { host: site.b.previewHost, headers: auth('b') })).status, 200);
  });

  test('the token is checked before any draft or branch read', async () => {
    site.a.store.log.length = 0;
    await request(preview.port, '/help', { host: `${branchLabel('feature/hero')}.${site.a.previewHost}`, headers: auth('b') });
    await request(preview.port, `/code/${cd.a.feature}/styles/styles.css`, { host: site.a.previewHost });
    assert.deepEqual(site.a.store.log, [], 'no store read before authentication');
  });

  test('preview-only code and draft media of A are not served by B or by live', async () => {
    const urls = [`/code/${cd.a.feature}/styles/styles.css`, ...draftMedia];
    // Positive control: A's preview serves them.
    for (const url of urls) {
      const host = url.startsWith('/code/') ? `${branchLabel('feature/hero')}.${site.a.previewHost}` : site.a.previewHost;
      assert.equal((await request(preview.port, url, { host, headers: auth('a') })).status, 200, url);
    }
    for (const url of urls) {
      for (const host of [site.b.previewHost, `${branchLabel('feature/hero')}.${site.b.previewHost}`]) {
        const res = await request(preview.port, url, { host, headers: auth('b') });
        assert.equal(res.status, 404, `${host} ${url}`);
        assert.equal(res.headers['x-foliwake-site'], 'b');
      }
      for (const host of [site.a.liveHost, site.b.liveHost]) {
        const res = await request(live.port, url, { host });
        assert.equal(res.status, 404, `${host} ${url}`);
        assert.equal(res.headers['cache-control'], 'no-store');
      }
    }
  });

  test('identical code and media in both buckets keep per-site live eligibility', async () => {
    // A's live code release and every media object in A's bucket copied byte for byte into B's bucket under the
    // same keys, but never committed on B's chain. Since the no-copy layout (one key for preview and live media,
    // contract releases-delivery.md §2), A's bucket also holds its preview-only media under the shared `media/`
    // keys: listed by A's preview, not by A's live.
    const codeKeys = site.a.store.keys().filter((k) => k.startsWith(`code/${cd.a.live}/`) || k === `code-releases/${cd.a.live}.json`);
    const mediaKeys = site.a.store.keys().filter((k) => k.startsWith('media/'));
    const draftKeys = draftMedia.map((url) => url.slice(1));
    assert.ok(draftKeys.every((key) => mediaKeys.includes(key)), 'preview-only media use the shared media/ keys');
    const liveMediaKeys = mediaKeys.filter((key) => !draftKeys.includes(key));
    assert.ok(codeKeys.length > 2 && liveMediaKeys.length > 0);
    await copyObjects(site.a.store, site.b.store, [...codeKeys, ...mediaKeys]);
    const liveUrls = [...servedCodeUrls(codeKeys, cd.a.live), ...liveMediaKeys.map((k) => `/${k}`)];
    const expectedOnLive = (id, url) => (id === 'a' && liveUrls.includes(url) ? 200 : 404);
    const urls = [...liveUrls, ...draftMedia];
    for (const order of [['a', 'b', 'a', 'b'], ['b', 'a', 'b']]) {
      for (const id of order) {
        for (const url of urls) {
          const res = await request(live.port, url, { host: site[id].liveHost });
          assert.equal(res.status, expectedOnLive(id, url), `${id} ${url}`);
          assert.equal(res.headers['x-foliwake-site'], id);
          if (res.status === 404) assert.equal(res.headers['cache-control'], 'no-store');
        }
      }
    }
    // Not eligible in B's preview either: neither B's live history nor B's branches mention it.
    for (const url of urls) {
      assert.equal((await request(preview.port, url, { host: site.b.previewHost, headers: auth('b') })).status, 404, url);
    }
  });

  test('a failing store fails only its own site, with no cross-site fallback', async () => {
    site.a.store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable', times: 100 });
    site.a.store.injectFault({ op: 'get', key: 'refs/preview.json', when: 'before', kind: 'unavailable', times: 100 });
    try {
      const a = await request(live.port, '/help', { host: site.a.liveHost });
      assert.equal(a.status, 503);
      assert.equal(a.headers['x-foliwake-site'], 'a');
      assert.equal(a.headers['cache-control'], 'no-store');
      assert.doesNotMatch(a.text, /here to help/);
      const aPreview = await request(preview.port, '/help', { host: site.a.previewHost, headers: auth('a') });
      assert.equal(aPreview.status, 503);
      assert.doesNotMatch(aPreview.text, /help/i);
      const probe = await request(live.port, '/__cache-probe', { host: site.a.liveHost });
      assert.equal(probe.status, 503, 'A cache probe reports sick');

      const b = await request(live.port, '/help', { host: site.b.liveHost });
      assert.equal(b.status, 200);
      assert.match(b.text, new RegExp(TEXT.b));
      assert.equal((await request(preview.port, '/help', { host: site.b.previewHost, headers: auth('b') })).status, 200);
      assert.equal((await request(live.port, '/__cache-probe', { host: site.b.liveHost })).status, 404, 'B probe healthy');
    } finally {
      site.a.store.clearFaults();
    }
    assert.equal((await request(live.port, '/help', { host: site.a.liveHost })).status, 200);
    const probe = await request(live.port, '/__cache-probe', { host: site.a.liveHost });
    assert.equal(probe.status, 404);
    assert.equal(probe.headers['cache-control'], 'no-store');
  });

  test('configuration errors are refused before listening', async () => {
    const a = originSite(site.a);
    const b = originSite(site.b);
    assert.throws(() => createSitesOrigin({ channel: 'live', sites: [a, { ...b, liveHosts: [site.a.liveHost] }] }), /assigned to both/);
    assert.throws(() => createSitesOrigin({ channel: 'live', sites: [a, { ...b, id: 'a' }] }), /Duplicate site id/);
    assert.throws(() => createSitesOrigin({ channel: 'preview', sites: [a, { ...b, previewBaseHost: `x.${site.a.previewHost}` }] }), /overlaps/);
    assert.throws(() => createSitesOrigin({ channel: 'live', sites: [a, { ...b, liveHosts: [`x.${site.a.previewHost}`] }] }), /falls under preview host/);
    assert.throws(() => createSitesOrigin({ channel: 'live', sites: [{ ...a, liveHosts: ['A.localhost'] }] }), /invalid host/);
    assert.throws(() => createSitesOrigin({ channel: 'live', sites: [{ ...a, liveHosts: ['a.localhost:8080'] }] }), /invalid host/);
    assert.throws(() => createSitesOrigin({ channel: 'live', sites: [{ ...a, authToken: TOKENS.a }] }), /only supported for the preview channel/);
  });

  test('network binding follows the single-site preview rules for every preview site', () => {
    const tls = { cert: 'x', key: 'y' };
    const sites = [originSite(site.a, { authToken: TOKENS.a }), originSite(site.b, { authToken: TOKENS.b })];
    assert.doesNotThrow(() => assertSitesBindAllowed({ channel: 'preview', host: '127.0.0.1', sites: sites.map(({ authToken, ...s }) => s) }));
    assert.throws(() => assertSitesBindAllowed({ channel: 'live', host: '0.0.0.0', tls, sites }), /loopback only/);
    assert.throws(() => assertSitesBindAllowed({ channel: 'preview', host: '0.0.0.0', sites }), /requires HTTPS/);
    assert.throws(() => assertSitesBindAllowed({ channel: 'preview', host: '0.0.0.0', tls, sites: [sites[0], { ...sites[1], authToken: null }] }), /site b/);
    assert.throws(() => assertSitesBindAllowed({ channel: 'preview', host: '0.0.0.0', tls, sites: [sites[0], { ...sites[1], authToken: 'short' }] }), /at least 32/);
    assert.doesNotThrow(() => assertSitesBindAllowed({ channel: 'preview', host: '0.0.0.0', tls, sites }));
  });

  test('a bucket bound to another site is refused at start-up', async () => {
    const foreign = createMemoryStore();
    await foreign.putCreateOnly('site.json', Buffer.from(JSON.stringify({ schema: 'site-binding/1', site: 'b', storage_target: 'http://127.0.0.1:8333/foliwake-b' })));
    await assert.rejects(startSitesOrigin({ channel: 'live', port: 0, sites: [{ ...originSite(site.a), store: foreign }], log() {} }), /bound to site "b"/);
    await assert.rejects(
      startSitesOrigin({ channel: 'live', port: 0, sites: [{ ...originSite(site.b), store: foreign, storageTarget: 'http://127.0.0.1:8333/foliwake-a' }], log() {} }),
      /storage target/,
    );
    const ok = await startSitesOrigin({ channel: 'live', port: 0, sites: [{ ...originSite(site.b), store: foreign, storageTarget: 'http://127.0.0.1:8333/foliwake-b' }], log() {} });
    await new Promise((resolve) => ok.close(resolve));
  });
});
