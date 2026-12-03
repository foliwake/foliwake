// History start page (admin redesign C3): the pages of one published version
// (HistoryService.pages and GET /history/<sr>/pages) — its own content
// release only, sorted by path, paginated, `openable` per the grant's path
// rule, the root-absent case — and POST /history/<sr>/open refusing an
// explicit unusable path (400 BAD_PATH) instead of silently opening `/`.
// Real publisher on a memory store (test/history/fixture.js); the admin API
// reads it through the S3 client with an injected fetch (no network).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { startAdminHistory } from '../../dist/history/admin.js';
import { HistoryService } from '../../dist/history/origin.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll } from '../publish/helpers.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from './fixture.js';

let fx;
let memory;
/** content release key → (record) => record: valid-looking replacements of a version's page list. */
const edits = new Map();

/** The memory store, with chosen content release records replaced on read. */
const edited = {
  kind: 'edited',
  async get(key) {
    const got = await memory.get(key);
    if (got.status !== 'ok' || !edits.has(key)) return got;
    return { ...got, body: Buffer.from(JSON.stringify(edits.get(key)(JSON.parse(got.body.toString('utf8'))))) };
  },
  putCreateOnly: async () => assert.fail('history must never write'),
  putIfMatch: async () => assert.fail('history must never write'),
};

const contentKey = async (release) => `content-releases/${JSON.parse((await memory.get(`site-releases/${release}.json`)).body.toString('utf8')).content_release}.json`;

function service() {
  return new HistoryService({ sites: [{ id: SITE, store: edited, liveHosts: [LIVE_HOST], dbPath: fx.dbPath }], adminAlive: () => true, log: () => {} });
}

before(async () => {
  memory = createMemoryStore();
  fx = await buildHistoryFixture(memory);
});

after(async () => {
  fx?.publisher.close();
  await cleanupAll();
});

describe('HistoryService.pages', () => {
  test('the pages of exactly that version, sorted by path, with titles; hasRoot', async () => {
    const r = fx.releases;
    const s = service();
    const r1 = await s.pages(SITE, r.R1);
    assert.deepEqual(r1, { entries: [{ path: '/', title: 'Home, first edition', openable: true }, { path: '/about', title: 'About', openable: true }], next: null, total: 2, hasRoot: true });
    const r4b = await s.pages(SITE, r.R4b);
    assert.deepEqual(r4b.entries.map((e) => e.path), ['/'], '/about was unpublished in R4b: not listed, never taken from another version');
    const init = await s.pages(SITE, r.init);
    assert.deepEqual(init, { entries: [], next: null, total: 0, hasRoot: false }, 'an empty version has no pages and no root');
    assert.equal(await s.pages(SITE, `sr_${'f'.repeat(32)}`), null, 'not published history');
  });

  test('root absent: hasRoot false, the existing pages are listed; unusable paths are not openable', async () => {
    const key = await contentKey(fx.releases.R1);
    edits.set(key, (cr) => {
      const { '/': _root, ...rest } = cr.entries;
      return { ...cr, entries: { ...rest, '/café menu': { ...rest['/about'], page_id: 'cafe', metadata: { ...rest['/about'].metadata, title: '  Café  ' } } } };
    });
    try {
      const got = await service().pages(SITE, fx.releases.R1);
      assert.equal(got.hasRoot, false);
      assert.equal(got.total, 2);
      assert.deepEqual(got.entries, [
        { path: '/about', title: 'About', openable: true },
        { path: '/café menu', title: 'Café', openable: false },
      ]);
    } finally {
      edits.delete(key);
    }
  });

  test('pagination: default 100, at most 200, offset cursor; unknown cursors are a RangeError', async () => {
    const key = await contentKey(fx.releases.R1);
    edits.set(key, (cr) => {
      const entries = { ...cr.entries };
      for (let i = 0; i < 250; i += 1) entries[`/p/${String(i).padStart(3, '0')}`] = { ...cr.entries['/about'], page_id: `p${i}` };
      return { ...cr, entries };
    });
    try {
      const s = service();
      const first = await s.pages(SITE, fx.releases.R1);
      assert.equal(first.total, 252);
      assert.equal(first.entries.length, 100);
      assert.equal(first.next, '100');
      assert.deepEqual(first.entries.slice(0, 3).map((e) => e.path), ['/', '/about', '/p/000']);
      const big = await s.pages(SITE, fx.releases.R1, { limit: 1000 });
      assert.equal(big.entries.length, 200, 'capped at 200');
      const walked = [];
      for (let cursor = null; ; ) {
        const page = await s.pages(SITE, fx.releases.R1, { cursor, limit: 64 });
        walked.push(...page.entries.map((e) => e.path));
        if (!page.next) break;
        cursor = page.next;
      }
      assert.equal(walked.length, 252);
      assert.deepEqual(walked, [...walked].sort(), 'sorted by path across pages');
      assert.equal(new Set(walked).size, 252, 'no page twice');
      for (const bad of ['253', '-1', 'abc', '1e2', '01']) await assert.rejects(s.pages(SITE, fx.releases.R1, { cursor: bad }), RangeError, bad);
      const end = await s.pages(SITE, fx.releases.R1, { cursor: '252' });
      assert.deepEqual([end.entries, end.next], [[], null], 'the end of the list');
    } finally {
      edits.delete(key);
    }
  });
});

describe('admin API: GET /history/<sr>/pages and POST /history/<sr>/open', () => {
  let history;
  /** An admin Site whose S3 client reads the fixture's memory store (injected fetch, no network). */
  const site = {
    id: SITE,
    missingCredentials: [],
    storageTarget: 'isolated',
    dbPath: null,
    liveHosts: [LIVE_HOST],
    liveUrl: `https://${LIVE_HOST}`,
    addresses: { historyUrlPattern: null },
    store: {
      endpoint: 'http://127.0.0.1:9',
      bucket: 'isolated',
      accessKeyId: 'fake-test-key',
      secretAccessKey: 'fake-test-secret',
      fetch: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(request.method, 'GET', 'read-only');
        const key = decodeURIComponent(new URL(request.url).pathname.replace(/^\/isolated\//, ''));
        const got = await edited.get(key);
        if (got.status !== 'ok') return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { 'content-type': 'application/xml' } });
        return new Response(got.body, { status: 200, headers: { etag: '"t"', 'content-type': 'application/json' } });
      },
    },
  };
  const call = (method, rest, { query = {}, body = {} } = {}) => history.api({ method, rest, siteId: SITE, adminSession: 's', query: new URLSearchParams(query), body });

  before(async () => {
    history = await startAdminHistory({ site: async () => site, adminAlive: () => true, port: 0, adminOrigin: 'http://127.0.0.1:8099', log: () => {} });
  });
  after(() => history?.close());

  test('a version whose content release record is unusable stays unavailable (no current-content fallback); runs first: a valid record is cached once read', async () => {
    const key = await contentKey(fx.releases.R1);
    edits.set(key, () => null); // JSON null: not a record
    try {
      await assert.rejects(call('GET', `/history/${fx.releases.R1}/pages`), (e) => e.status === 500 && /^HISTORY_/.test(e.code));
    } finally {
      edits.delete(key);
    }
  });

  test('pages: the listing, limit and cursor validation, unknown release', async () => {
    const [status, got] = await call('GET', `/history/${fx.releases.R1}/pages`);
    assert.equal(status, 200);
    assert.deepEqual(got, { entries: [{ path: '/', title: 'Home, first edition', openable: true }, { path: '/about', title: 'About', openable: true }], next: null, total: 2, hasRoot: true });
    const [, one] = await call('GET', `/history/${fx.releases.R1}/pages`, { query: { limit: '1' } });
    assert.deepEqual([one.entries.length, one.next], [1, '1']);
    const [, rest] = await call('GET', `/history/${fx.releases.R1}/pages`, { query: { limit: '1', cursor: one.next } });
    assert.deepEqual(rest.entries.map((e) => e.path), ['/about']);
    await assert.rejects(call('GET', `/history/${fx.releases.R1}/pages`, { query: { cursor: '99' } }), (e) => e.status === 400 && e.code === 'BAD_CURSOR');
    for (const limit of ['0', '-3', 'many', '2.5']) await assert.rejects(call('GET', `/history/${fx.releases.R1}/pages`, { query: { limit } }), (e) => e.status === 400 && e.code === 'BAD_REQUEST', limit);
    await assert.rejects(call('GET', `/history/sr_${'e'.repeat(32)}/pages`), (e) => e.status === 404 && e.code === 'HISTORY_NOT_PUBLISHED');
    await assert.rejects(call('GET', '/history/not-a-release/pages'), (e) => e.status === 400);
  });

  test('open: an explicit unusable path is 400 BAD_PATH; omitted or null opens /; a valid path is used', async () => {
    for (const path of ['about', '//evil.example/x', '/a b', '/café', '/x?y=1', '/x#y', 42, '', ['/']]) {
      await assert.rejects(call('POST', `/history/${fx.releases.R1}/open`, { body: { path } }), (e) => e.status === 400 && e.code === 'BAD_PATH', JSON.stringify(path));
    }
    // The grant's start path is checked through the history listener's redirect (Host header via node:http).
    const http = await import('node:http');
    const redirectOf = async (body) => {
      const [, got] = await call('POST', `/history/${fx.releases.R1}/open`, { body });
      const url = new URL(got.url);
      return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: history.port, path: `${url.pathname}${url.search}`, headers: { host: url.host } }, (res) => {
          res.resume();
          resolve(res.headers.location);
        });
        req.on('error', reject);
        req.end();
      });
    };
    assert.equal(await redirectOf({}), '/');
    assert.equal(await redirectOf({ path: null }), '/');
    assert.equal(await redirectOf({ path: '/about' }), '/about');
  });
});
