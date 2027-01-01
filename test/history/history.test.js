// Website history acceptance (task acceptance 1–9) on the isolated R1–R4 +
// rollback fixture (test/history/fixture.js), real publisher, memory store,
// history listener over real HTTP with explicit Host headers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HistoryService } from '../../dist/history/origin.js';
import { createOrigin } from '@foliwake/origin/server';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, readJson } from '../publish/helpers.js';
import { LIVE_HOST, SITE, TIMES, aboutPage, buildHistoryFixture, codeVariant, homePage } from './fixture.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = (sr) => sr.slice(3);

/** GET/any method to the listener with an explicit Host (the history host). */
function request(port, host, pathName, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathName, method, headers: { host, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A store wrapper: counts writes, and can hide or corrupt chosen keys on read. */
function observedStore(inner) {
  const counts = { writes: 0, reads: 0 };
  const hidden = new Set();
  const corrupt = new Set();
  const transform = new Map(); // key -> (bytes) => bytes (valid-looking replacements)
  return {
    counts,
    hidden,
    corrupt,
    transform,
    store: {
      kind: 'observed',
      async get(key) {
        counts.reads += 1;
        if (hidden.has(key)) return { status: 'missing' };
        const got = await inner.get(key);
        if (got.status === 'ok' && corrupt.has(key)) return { ...got, body: Buffer.concat([got.body, Buffer.from('tampered')]) };
        if (got.status === 'ok' && transform.has(key)) return { ...got, body: transform.get(key)(got.body) };
        return got;
      },
      async putCreateOnly() {
        counts.writes += 1;
        throw new Error('history must never write');
      },
      async putIfMatch() {
        counts.writes += 1;
        throw new Error('history must never write');
      },
    },
  };
}

let fx;
let memory;
let observed;
let service;
let server;
let port;
let fake; // a fake "current website / source" endpoint that counts every call
let fakeCalls = 0;
let alive;

const hostOf = (release, site = SITE) => `r-${hex(release)}--${site}.history.localhost:${port}`;

async function enter(release, { timeZone = 'Europe/Berlin', site = SITE, adminSession = 'admin-A' } = {}) {
  const opened = await service.open({ site, release, adminSession, timeZone });
  assert.ok(opened, `open ${release}`);
  const url = new URL(opened.url);
  assert.equal(url.hostname, hostOf(release, site).replace(/:\d+$/, ''));
  const res = await request(port, url.host, `${url.pathname}${url.search}`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, '/');
  const cookie = res.headers['set-cookie'][0].split(';')[0];
  return { host: url.host, cookie, get: (p, o = {}) => request(port, url.host, p, { ...o, headers: { cookie, ...(o.headers ?? {}) } }) };
}

const mainOf = (html) => html.slice(html.indexOf('<main>'), html.indexOf('</main>'));

before(async () => {
  memory = createMemoryStore();
  fx = await buildHistoryFixture(memory, { settings: 'version: 1\n# private source\n' });
  observed = observedStore(memory);
  fake = http.createServer((req, res) => {
    fakeCalls += 1;
    res.end('live');
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  alive = new Set(['admin-A', 'admin-B']);
  service = new HistoryService({
    sites: [
      { id: SITE, store: observed.store, liveHosts: [LIVE_HOST], liveUrl: `http://127.0.0.1:${fake.address().port}`, dbPath: fx.dbPath },
      { id: 'other', store: createMemoryStore(), liveHosts: ['other.example.test'] },
    ],
    adminAlive: (id) => alive.has(id),
    adminOrigin: 'http://127.0.0.1:8099',
    log: () => {},
  });
  server = await service.listen({ port: 0 });
  port = service.port;
});

after(async () => {
  server?.close();
  server?.closeAllConnections();
  fake?.close();
  fx?.publisher.close();
  await cleanupAll();
});

describe('history list and time selection', () => {
  test('the list is the committed live chain with exact go-live times, events and actors', async () => {
    const { entries, next, head } = await (await service.history(SITE)).page({ limit: 50 });
    const r = fx.releases;
    assert.equal(head, r.RB);
    assert.equal(next, null);
    assert.deepEqual(entries.map((e) => e.release), [r.RB, r.R4b, r.R4a, r.R3, r.R2, r.R1, r.init]);
    assert.deepEqual(entries.map((e) => e.event), ['rollback_full', 'unpublish', 'content_publish', 'code_release', 'content_publish', 'content_publish', 'init']);
    assert.deepEqual(entries.map((e) => e.liveFrom), [TIMES.RB, TIMES.R4b, TIMES.R4a, TIMES.R3, TIMES.R2, TIMES.R1, TIMES.init]);
    assert.ok(entries.every((e) => e.timeQuality === 'exact'));
    assert.equal(entries[0].rollbackTo, r.R2);
    assert.equal(entries[0].current, true);
    assert.equal(entries[1].liveUntil, TIMES.RB);
    assert.deepEqual(entries.map((e) => e.requestedBy), ['owner', 'alice', 'alice', 'ci', 'bob', 'alice', 'fixture']);
    assert.equal(entries[3].codeRelease, fx.codeY);
    assert.equal(entries[3].contentRelease, entries[4].contentRelease, 'code-only publication keeps the content release');
    assert.equal(entries[0].contentRelease, entries[4].contentRelease, 'rollback = R2 content');
    assert.equal(entries[0].codeRelease, fx.codeX, 'rollback = R2 code');
  });

  test('pagination walks the chain with a cursor; unknown cursors are refused', async () => {
    const history = await service.history(SITE);
    const first = await history.page({ limit: 3 });
    const second = await history.page({ cursor: first.next, limit: 3 });
    const third = await history.page({ cursor: second.next, limit: 3 });
    assert.deepEqual([...first.entries, ...second.entries, ...third.entries].map((e) => e.release).length, 7);
    assert.equal(third.next, null);
    await assert.rejects(history.page({ cursor: `sr_${'f'.repeat(32)}` }), RangeError);
  });

  test('time selection = what was live then, incl. code-only changes, rollbacks and exact boundaries', async () => {
    const history = await service.history(SITE);
    const at = async (iso) => (await history.liveAt(new Date(iso))).entry?.release ?? null;
    const r = fx.releases;
    assert.equal(await at('2026-10-19T23:59:59Z'), null, 'before the first release');
    assert.equal(await at(TIMES.init), r.init, 'boundary is inclusive');
    assert.equal(await at('2026-10-23T16:04:59.999Z'), r.R2, 'one ms before the code-only publication');
    assert.equal(await at(TIMES.R3), r.R3);
    assert.equal(await at('2026-10-23T20:05:00+02:00'), r.R4a, '18:05Z given with a +02:00 offset');
    assert.equal(await at('2026-10-23T21:00:00+02:00'), r.R4b);
    assert.equal(await at('2026-10-24T08:00:00Z'), r.RB, 'after the rollback: the rollback release (R2 pair), not R2 itself');
    const result = await history.liveAt(new Date('2026-10-22T12:00:00Z'));
    assert.equal(result.approximate, false);
  });

  test('without recorded commit times the answer is flagged approximate', async () => {
    const plain = new HistoryService({ sites: [{ id: SITE, store: memory, liveHosts: [LIVE_HOST] }], adminAlive: () => true, log: () => {} });
    const history = await plain.history(SITE);
    const { entries } = await history.page({});
    assert.equal(entries[0].timeQuality, 'exact', 'the head time comes from refs/live.json');
    assert.ok(entries.slice(1).every((e) => e.timeQuality === 'approximate'));
    assert.equal((await history.liveAt(new Date('2026-10-22T12:00:00Z'))).approximate, true);
  });
});

describe('browsing (acceptance 1–3)', () => {
  test('1. each release shows its own content/frontend pair; 3. live is unchanged by browsing', async () => {
    const liveBefore = (await memory.get('refs/live.json')).body;
    const r = fx.releases;
    const expect = {
      R1: { title: 'Home, first edition', code: fx.codeX, about: 'We started in 2020.' },
      R2: { title: 'Home, first edition', code: fx.codeX, about: 'We started in 2020 and moved in 2024.' },
      R3: { title: 'Home, first edition', code: fx.codeY, about: 'We started in 2020 and moved in 2024.' },
      R4b: { title: 'Home, first edition', code: fx.codeY, about: null },
      RB: { title: 'Home, first edition', code: fx.codeX, about: 'We started in 2020 and moved in 2024.' },
    };
    const images = {};
    for (const [name, want] of Object.entries(expect)) {
      const v = await enter(r[name]);
      const home = await v.get('/');
      assert.equal(home.status, 200, name);
      assert.equal(home.headers['x-code-release'], want.code, `${name} frontend`);
      assert.equal(home.headers['x-foliwake-history-release'], r[name]);
      assert.match(home.text, new RegExp(`/code/${want.code}/styles/styles.css`));
      assert.match(home.text, /Viewing published version from \d+ Oct 2026, \d\d:\d\d \(Europe\/Berlin, UTC\+0[12]:00\) — read-only/);
      images[name] = /<img src="(\/media\/[0-9a-f]{64}\.jpg)"/.exec(home.text)[1];
      const about = await v.get('/about');
      if (want.about) {
        assert.equal(about.status, 200, `${name} /about`);
        assert.match(about.text, new RegExp(want.about.replace(/[.]/g, '\\.')));
      } else {
        assert.equal(about.status, 404, `${name}: /about was removed`);
        assert.equal(about.headers['x-foliwake-history-problem'], 'page-not-in-version');
        assert.match(about.text, /did not exist in this published version/);
        assert.match(about.text, /Viewing published version from/, 'banner stays on the not-found page');
      }
      // Plain HTML URLs are not offered by the history view.
      for (const plain of ['/about.plain.html', '/index.plain.html']) {
        const res = await v.get(plain);
        assert.equal(res.status, 404, `${name} ${plain}`);
        assert.equal(res.headers['x-foliwake-history-problem'], 'page-not-in-version');
      }
      const css = await v.get(`/code/${want.code}/styles/styles.css`);
      assert.equal(css.status, 200);
      assert.match(css.text, new RegExp(`history fixture frontend ${want.code === fx.codeX ? 'X' : 'Y'}`));
    }
    assert.equal(images.R1, images.R2, 'R2 keeps the unrelated page');
    assert.notEqual(images.R1, (await enter(r.R4a).then((v) => v.get('/'))).text.match(/<img src="(\/media\/[^"]+)"/)[1], 'R4a has the new image');
    assert.equal(images.RB, images.R1, 'rollback to R2 shows the old image again');
    // 3. old image of R1 is served from R1's retained objects with its verified bytes.
    const v1 = await enter(r.R1);
    const img = await v1.get(images.R1);
    assert.equal(img.status, 200);
    assert.equal(img.headers['content-type'], 'image/jpeg');
    assert.equal(sha256(img.bytes), images.R1.slice(7, 71));
    assert.equal(img.headers['cache-control'], 'private, no-cache');
    assert.deepEqual((await memory.get('refs/live.json')).body, liveBefore, 'browsing did not move live');
    assert.equal(observed.counts.writes, 0);
  });

  test('2. links stay in the release: root-relative, rewritten absolute same-site, marked external', async () => {
    const v = await enter(fx.releases.R1);
    const home = await v.get('/');
    const main = mainOf(home.text);
    assert.match(main, /<a href="\/about">about us<\/a>/);
    assert.match(main, /<a href="\/about\?from=home#team" data-foliwake-history-rewritten="href">absolute about link<\/a>/);
    assert.match(main, /<a href="https:\/\/example\.org\/elsewhere" data-foliwake-history-external>external page<\/a>/);
    const viaQuery = await v.get('/about?from=home');
    assert.equal(viaQuery.status, 200, 'query strings are ignored for the page lookup, as on live');
    assert.match(mainOf(viaQuery.text), /<a href="\/" data-foliwake-history-rewritten="href">home<\/a>/);
    // The stored body is unchanged: its digest is the recorded one.
    const cr = await readJson(memory, `content-releases/${(await readJson(memory, `site-releases/${fx.releases.R1}.json`)).content_release}.json`);
    assert.equal(home.headers['x-foliwake-body-digest'], cr.entries['/'].body);
  });

  test('a code file or media of ANOTHER release is not served on this release host', async () => {
    const v = await enter(fx.releases.R1);
    assert.equal((await v.get(`/code/${fx.codeY}/styles/styles.css`)).status, 404, "R3's frontend is not part of R1");
    const r4 = await enter(fx.releases.R4a);
    const newImage = (await r4.get('/')).text.match(/<img src="(\/media\/[^"]+)"/)[1];
    assert.equal((await v.get(newImage)).status, 404, "R4a's image is not part of R1");
    assert.equal((await v.get('/code/cd_0/x.js')).status, 404);
  });
});

describe('isolation from later changes (acceptance 4)', () => {
  test('source edit, preview and a later publication do not alter a historical view', async () => {
    const v = await enter(fx.releases.R2);
    const before = { home: (await v.get('/')).text, about: (await v.get('/about')).text };
    await writeFile(path.join(fx.ws, 'content/home.md'), homePage('Home, brand new', 'new.jpg'));
    await writeFile(path.join(fx.ws, 'content/about.md'), aboutPage('Rewritten today.'));
    fx.clock.set('2026-10-24T12:00:00Z');
    const preview = await fx.publisher.preview({ pages: ['home', 'about'] });
    assert.ok(['committed', 'done'].includes(preview.state), JSON.stringify(preview));
    const pub = await fx.publisher.publish({ pages: ['home', 'about'], requestedBy: 'later' });
    assert.ok(['committed', 'done'].includes(pub.state), JSON.stringify(pub));
    const again = { home: (await v.get('/')).text, about: (await v.get('/about')).text };
    assert.deepEqual(again, before, 'byte-identical historical HTML');
    const { entries } = await (await service.history(SITE)).page({ limit: 2 });
    assert.equal(entries[0].release, pub.siteRelease, 'the new publication is the new head');
    assert.equal(entries[1].liveUntil, '2026-10-24T12:00:00.000Z');
  });
});

describe('access (acceptance 6)', () => {
  test('unauthenticated HTML and assets are refused; cookies do not cross releases', async () => {
    const r = fx.releases;
    const host = hostOf(r.R1);
    const page = await request(port, host, '/');
    assert.equal(page.status, 401);
    assert.match(page.text, /Sign-in required/);
    assert.doesNotMatch(page.text, /first edition/);
    assert.equal((await request(port, host, `/code/${fx.codeX}/styles/styles.css`)).status, 401);
    assert.equal((await request(port, host, '/media/' + 'a'.repeat(64) + '.jpg')).status, 401);
    const v1 = await enter(r.R1);
    const crossed = await request(port, hostOf(r.R2), '/', { headers: { cookie: v1.cookie } });
    assert.equal(crossed.status, 401, 'an R1 session is not valid on the R2 host');
    const otherSite = await request(port, hostOf(r.R1, 'other'), '/', { headers: { cookie: v1.cookie } });
    assert.equal(otherSite.status, 401);
  });

  test('admin logout revokes history; forged/replayed grants are refused', async () => {
    const v = await enter(fx.releases.R1, { adminSession: 'admin-B' });
    assert.equal((await v.get('/')).status, 200);
    alive.delete('admin-B');
    assert.equal((await v.get('/')).status, 401);
    const forged = await request(port, hostOf(fx.releases.R1), `/_foliwake-history/enter?grant=${'A'.repeat(43)}`);
    assert.equal(forged.status, 403);
    assert.equal(forged.headers['set-cookie'], undefined);
  });

  test('guessed, cross-site, preview and uncommitted releases are not published history', async () => {
    const r = fx.releases;
    assert.equal(await service.open({ site: 'other', release: r.R1, adminSession: 'admin-A' }), null, 'release of another site');
    assert.equal(await service.open({ site: SITE, release: `sr_${'0'.repeat(32)}`, adminSession: 'admin-A' }), null, 'guessed id');
    const previewRef = await readJson(memory, 'refs/preview.json');
    assert.equal(await service.open({ site: SITE, release: previewRef.site_release, adminSession: 'admin-A' }), null, 'preview release');
    // A prepared-but-never-committed site release record in the bucket (e.g. a lost CAS).
    const orphan = `sr_${'9'.repeat(32)}`;
    const record = await readJson(memory, `site-releases/${r.R1}.json`);
    await memory.putCreateOnly(`site-releases/${orphan}.json`, Buffer.from(JSON.stringify({ ...record })));
    assert.equal(await service.open({ site: SITE, release: orphan, adminSession: 'admin-A' }), null, 'uncommitted release');
  });

  test('response headers: no shared caching, CSP, no framing, no CORS', async () => {
    const v = await enter(fx.releases.R1);
    const home = await v.get('/');
    assert.equal(home.headers['cache-control'], 'private, no-store');
    assert.match(home.headers['content-security-policy'], /form-action 'none'/);
    assert.match(home.headers['content-security-policy'], /connect-src 'self'/);
    assert.match(home.headers['content-security-policy'], /worker-src 'none'/);
    // The page's one inline script is the import map of `foliwake`: allowed by its hash, nothing else inline.
    const map = /<script type="importmap">(.*?)<\/script>/.exec(home.text);
    assert.ok(map, 'the page has the import map');
    assert.deepEqual(JSON.parse(map[1]), { imports: { '@foliwake/block-kit': `/code/${(await readJson(memory, `site-releases/${fx.releases.R1}.json`)).code_release}/_foliwake/block-kit.js` } });
    const hash = createHash('sha256').update(map[1]).digest('base64');
    assert.match(home.headers['content-security-policy'], new RegExp(`script-src 'self' 'sha256-${hash.replace(/[+/]/g, '\\$&')}';`));
    assert.doesNotMatch(home.headers['content-security-policy'], /unsafe-inline'[^;]*;[^;]*script|script-src[^;]*unsafe-inline/);
    assert.equal(home.headers['x-frame-options'], 'DENY');
    assert.equal(home.headers['referrer-policy'], 'no-referrer');
    assert.equal(home.headers['access-control-allow-origin'], undefined);
    assert.equal(home.headers['x-robots-tag'], 'noindex, nofollow');
  });

  test('only history hosts of configured sites are answered', async () => {
    assert.equal((await request(port, `127.0.0.1:${port}`, '/')).status, 421);
    assert.equal((await request(port, `${LIVE_HOST}`, '/')).status, 421);
    assert.equal((await request(port, `r-${hex(fx.releases.R1)}--nosite.history.localhost`, '/')).status, 404);
  });
});

describe('read-only (acceptance 7)', () => {
  test('mutating methods fail; no write, publication or outside call happens', async () => {
    const v = await enter(fx.releases.R1);
    const publishedBefore = (await fx.publisher.status()).operations.length;
    const writesBefore = memory.log.filter(([op]) => op !== 'get').length;
    const callsBefore = fakeCalls;
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      for (const p of ['/', '/about', '/api/sites/hist/publish', '/_foliwake-history/enter', `/code/${fx.codeX}/styles/styles.css`]) {
        const res = await v.get(p, { method, body: '{"pages":["home"]}', headers: { 'content-type': 'application/json' } });
        assert.equal(res.status, 405, `${method} ${p}`);
        assert.equal(res.headers.allow, 'GET, HEAD');
      }
    }
    for (const p of ['/api/project', '/api/sites/hist/publish', '/_foliwake-history/admin', '/_foliwake-history/']) {
      assert.equal((await v.get(p)).status, 404, p);
    }
    const head = await v.get('/', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.bytes.length, 0);
    assert.equal((await fx.publisher.status()).operations.length, publishedBefore, 'no publisher operation');
    assert.equal(memory.log.filter(([op]) => op !== 'get').length, writesBefore, 'no store write');
    assert.equal(observed.counts.writes, 0);
    assert.equal(fakeCalls, callsBefore, 'the current website / source endpoint was never called');
  });
});

describe('missing and corrupt objects (acceptance 8)', () => {
  test('missing/corrupt objects give honest errors; never a live fallback', async () => {
    const r = fx.releases;
    const v = await enter(r.R1);
    const home = await v.get('/');
    const image = home.text.match(/<img src="\/(media\/[^"]+)"/)[1];
    const sr = await readJson(memory, `site-releases/${r.R1}.json`);
    const cr = await readJson(memory, `content-releases/${sr.content_release}.json`);
    const aboutBlob = `blobs/sha256/${cr.entries['/about'].body.slice(7)}`;
    const callsBefore = fakeCalls;
    try {
      observed.hidden.add(image);
      const missing = await v.get(`/${image}`);
      assert.equal(missing.status, 404);
      assert.equal(missing.headers['x-foliwake-history-problem'], 'missing-object');
      assert.match(missing.text, /not fetched from the current website/);
      observed.corrupt.add(`code/${fx.codeX}/styles/styles.css`);
      const bad = await v.get(`/code/${fx.codeX}/styles/styles.css`);
      assert.equal(bad.status, 500);
      assert.equal(bad.headers['x-foliwake-history-problem'], 'integrity');
      observed.corrupt.add(aboutBlob);
      const badPage = await v.get('/about');
      assert.equal(badPage.status, 500);
      assert.equal(badPage.headers['x-foliwake-history-problem'], 'integrity');
      assert.doesNotMatch(badPage.text, /We started/);
      const availability = await service.availability(SITE, r.R1);
      assert.equal(availability.state, 'partially_unavailable');
      assert.deepEqual(availability.problems.map((p) => p.problem).sort(), ['corrupt', 'corrupt', 'missing']);
    } finally {
      observed.hidden.clear();
      observed.corrupt.clear();
    }
    assert.equal((await service.availability(SITE, r.R1)).state, 'available');
    // A missing content-release record makes the version unavailable (fresh service: no cached records).
    const fresh = new HistoryService({ sites: [{ id: SITE, store: observed.store, liveHosts: [LIVE_HOST] }], adminAlive: () => true, log: () => {} });
    observed.hidden.add(`content-releases/${sr.content_release}.json`);
    try {
      assert.equal((await fresh.availability(SITE, r.R1)).state, 'unavailable');
    } finally {
      observed.hidden.clear();
    }
    assert.equal(fakeCalls, callsBefore);
  });
});

test('a history host never serves the private source or settings record', async () => {
  const { get } = await enter(fx.releases.R1);
  const id = fx.codeX;
  const record = await readJson(memory, `code-releases/${id}.json`);
  assert.ok(record.files['site.yaml'] && record.site_settings);
  assert.equal((await get(`/code/${id}/styles/styles.css`)).status, 200);
  for (const route of [`/code-releases/${id}.json`, `/code/${id}/site.yaml`, `/code/${id}/site_settings`]) {
    assert.equal((await get(route)).status, 404, route);
  }
  assert.doesNotMatch((await get(`/code/${id}/shell.json`)).text, /private source|site_settings/);
});

describe('page shell integrity (review round 2, finding 3)', () => {
  test('a corrupt-but-valid shell, or a shell without a declared digest, makes the version unavailable', async () => {
    const r = fx.releases;
    const cd = await readJson(memory, `code-releases/${fx.codeX}.json`);
    const shellKey = `code/${fx.codeX}/${cd.shell}`;
    const fresh = () => new HistoryService({ sites: [{ id: SITE, store: observed.store, liveHosts: [LIVE_HOST] }], adminAlive: () => true, log: () => {} });
    const browseHome = async (svc) => {
      const server2 = await svc.listen({ port: 0 });
      try {
        const opened = await svc.open({ site: SITE, release: r.R1, adminSession: 'x' });
        const url = new URL(opened.url);
        const entered = await request(svc.port, url.host, `${url.pathname}${url.search}`);
        return await request(svc.port, url.host, '/', { headers: { cookie: entered.headers['set-cookie'][0].split(';')[0] } });
      } finally {
        server2.close();
        server2.closeAllConnections();
      }
    };
    try {
      // Same html_contract, valid JSON, but no stylesheets/scripts/metadata: must not render as the old website.
      observed.transform.set(shellKey, (bytes) => {
        const shell = JSON.parse(bytes.toString('utf8'));
        return Buffer.from(JSON.stringify({ ...shell, stylesheets: [], module_scripts: [], metadata_fields: [] }));
      });
      const svc = fresh();
      const res = await browseHome(svc);
      assert.equal(res.status, 500);
      assert.equal(res.headers['x-foliwake-history-problem'], 'integrity');
      assert.match(res.text, /page shell .* failed its digest check/);
      assert.doesNotMatch(res.text, /first edition/, 'nothing of the altered page is shown');
      assert.equal((await svc.availability(SITE, r.R1)).state, 'unavailable');
      observed.transform.clear();
      // The code release record declares no digest for its shell.
      await codeVariant(memory, observed.transform, r.R1, (record) => {
        delete record.files[record.shell];
      });
      const noDigest = await browseHome(fresh());
      assert.equal(noDigest.status, 500);
      assert.match(noDigest.text, /declares no digest for its page shell/);
    } finally {
      observed.transform.clear();
    }
    assert.equal((await browseHome(fresh())).status, 200, 'intact shell renders again');
  });
});

describe('existing routes (acceptance 9)', () => {
  test('the live origin on the same bucket still serves the current live release only', async () => {
    const origin = createOrigin({ store: memory, site: SITE, channel: 'live', log: () => {} });
    await new Promise((r) => origin.listen(0, '127.0.0.1', r));
    try {
      const res = await request(origin.address().port, LIVE_HOST, '/');
      assert.equal(res.status, 200);
      assert.match(res.text, /Home, brand new/, 'live shows the latest publication');
      assert.doesNotMatch(res.text, /foliwake-history/, 'no history wrapper on live');
    } finally {
      origin.close();
    }
  });
});
