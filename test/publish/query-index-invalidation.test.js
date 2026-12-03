// Query index invalidation: the union-of-targets
// purge scope persisted with the target before commit_pending (recomputed on
// rebase), and the durable all-mutable recovery scope (intent, queue, audit,
// forward-only migration, restart).
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { createVarnishPurger, renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { openDatabase } from '../../dist/publish/db.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, dbIn, git, live, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const QUERY = `version: 1
indices:
  default:
    include: ["/**"]
    target: /query-index.json
    properties: [title]
  lessons:
    include: ["/lessons/**"]
    target: /lessons/query-index.json
    properties: [title]
`;

const lessonPage = (id, title) => `---
id: ${id}
path: /lessons/${id}
title: ${title}
---

# ${title}
`;

async function commitQuery(ws, query) {
  await writeFile(path.join(ws, 'query.yaml'), query);
  git(ws, 'add', 'query.yaml');
  commitCode(ws, 'query config');
}

// A recording purger: every purge request as given.
function recorder() {
  const calls = [];
  return { calls, purger: { kind: 'test', target: 'test', async purge(request) { calls.push(structuredClone(request)); } } };
}

async function querySetup(options = {}) {
  const ws = await makeWorkspace();
  await commitQuery(ws, options.query ?? QUERY);
  const store = options.store ?? createMemoryStore();
  const scopes = [];
  const publisher = await open(ws, store, {
    ...options,
    hooks: {
      // The stored intent right before the CAS: its scope is already durable (saved before commit_pending).
      beforeCas: async (intent) => {
        scopes.push({ kind: intent.kind, state: intent.state, urls: intent.invalidation.urls, allHtml: intent.invalidation.all_html });
        await options.beforeCas?.(intent);
      },
    },
  });
  await publisher.init({});
  return { ws, store, publisher, scopes };
}

test('publish: only the targets whose digest changed are added to the page paths, before commit_pending', async () => {
  const { ws, publisher, scopes } = await querySetup();
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  let result = await publisher.publish({ pages: ['a'] });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.deepEqual(scopes.at(-1), { kind: 'content_publish', state: 'commit_pending', urls: ['/lessons/a', '/lessons/query-index.json', '/query-index.json'], allHtml: false });
  // A page outside /lessons: the lessons index is unchanged and not purged.
  result = await publisher.publish({ pages: ['help'] });
  assert.deepEqual(scopes.at(-1).urls, ['/help', '/query-index.json']);
  // Rows carry the same scope.
  assert.deepEqual(publisher.invalidations(result.operationId).map((row) => JSON.parse(row.urls)), [['/help', '/query-index.json'], ['/help', '/query-index.json']]);
  // A republish that changes the body but no index property: no index purged.
  await writeContent(ws, 'a.md', `${lessonPage('a', 'A')}\nMore text.\n`);
  result = await publisher.publish({ pages: ['a'] });
  assert.equal(result.state, 'committed');
  assert.deepEqual(scopes.at(-1).urls, ['/lessons/a']);
  publisher.close();
});

test('code release: all HTML plus the union of old and new targets (removed and renamed targets purged)', async () => {
  const { ws, publisher, scopes } = await querySetup();
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  await publisher.publish({ pages: ['a'] });
  // Rename /lessons/query-index.json → /lessons/index.json and drop nothing else.
  await commitQuery(ws, QUERY.replace('target: /lessons/query-index.json', 'target: /lessons/index.json'));
  const prepared = await publisher.prepareCode({});
  const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease });
  assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
  assert.deepEqual(scopes.at(-1), { kind: 'code_release', state: 'commit_pending', urls: ['/lessons/index.json', '/lessons/query-index.json'], allHtml: true });
  // Code without query.yaml: every target is removed and purged.
  git(ws, 'rm', '-q', 'query.yaml');
  commitCode(ws, 'no query config');
  const bare = await publisher.prepareCode({});
  await publisher.promoteCode({ codeRelease: bare.codeRelease });
  assert.deepEqual(scopes.at(-1).urls, ['/lessons/index.json', '/query-index.json']);
  // Code rollback to the renamed config: both come back.
  const rolled = await publisher.rollbackCode({ to: prepared.codeRelease });
  assert.equal(rolled.state, 'committed', JSON.stringify(rolled));
  assert.deepEqual(scopes.at(-1), { kind: 'rollback_code', state: 'commit_pending', urls: ['/lessons/index.json', '/query-index.json'], allHtml: true });
  publisher.close();
});

test('full rollback: the target manifest against live, with the page paths', async () => {
  const { ws, store, publisher, scopes } = await querySetup();
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  await publisher.publish({ pages: ['a'] });
  const target = await live(store);
  await writeContent(ws, 'b.md', lessonPage('b', 'B'));
  await publisher.publish({ pages: ['b', 'help'] });
  const result = await publisher.rollback({ to: target.ref.site_release });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.deepEqual(scopes.at(-1), { kind: 'rollback_full', state: 'commit_pending', urls: ['/help', '/lessons/b', '/lessons/query-index.json', '/query-index.json'], allHtml: false });
  publisher.close();
});

test('rebase recomputes the scope against the new base; ambiguous recovery keeps it', async () => {
  const store = createMemoryStore();
  let interleave = null;
  const { ws, publisher, scopes } = await querySetup({
    store,
    beforeCas: async () => {
      const fn = interleave;
      interleave = null;
      if (fn) await fn();
    },
  });
  // B promotes code without query.yaml while A's publication waits for its CAS: A rebases onto
  // that code, so its release has no indexes and, against B's release (none either), no index scope.
  const wsB = await makeWorkspace();
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  const bare = await B.prepareCode({});
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  interleave = async () => assert.equal((await B.promoteCode({ codeRelease: bare.codeRelease })).state, 'committed');
  const result = await publisher.publish({ pages: ['a'] });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.deepEqual(scopes.at(-2).urls, ['/lessons/a', '/lessons/query-index.json', '/query-index.json'], 'first attempt against the old base');
  assert.deepEqual(scopes.at(-1).urls, ['/lessons/a'], 'rebased: recomputed against the new base');
  assert.deepEqual(JSON.parse(publisher.invalidations(result.operationId)[0].urls), ['/lessons/a']);
  assert.equal((await live(store)).sr.indexes, undefined);

  // Back to code with query.yaml, then an ambiguous CAS: the scope saved before commit_pending is the one queued.
  const withQuery = await publisher.prepareCode({});
  assert.equal((await publisher.promoteCode({ codeRelease: withQuery.codeRelease })).state, 'committed');
  await writeContent(ws, 'c.md', lessonPage('c', 'C'));
  store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
  const ambiguous = await publisher.publish({ pages: ['c'] });
  assert.equal(ambiguous.state, 'committed', JSON.stringify(ambiguous));
  assert.ok(publisher.history(ambiguous.operationId).some((h) => h.state === 'commit_unknown'));
  assert.deepEqual(JSON.parse(publisher.invalidations(ambiguous.operationId)[0].urls), ['/lessons/c', '/lessons/query-index.json', '/query-index.json']);
  publisher.close();
  B.close();
});

test('recovery without a database: all-mutable with both phases, durable across a restart, retried, audited', async () => {
  const ws = await makeWorkspace();
  await commitQuery(ws, QUERY);
  const store = createMemoryStore();
  const first = await open(ws, store, { purger: null });
  await first.init({});
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  await first.publish({ pages: ['a'] });
  first.close();

  // A fresh database (lost state) with a failing cache: rows stay pending.
  const dbPath = dbIn(ws, 'fresh.sqlite');
  let fail = true;
  const sent = [];
  const failing = { kind: 'test', target: 'test', async purge(request) { sent.push(structuredClone(request)); if (fail) throw new Error('cache down'); } };
  const fresh = await open(ws, store, { dbPath, purger: failing, settleDelayMs: 0 });
  const report = await fresh.recover();
  const recovery = report.operations.find((o) => o.kind === 'recovery_purge');
  assert.ok(recovery, JSON.stringify(report));
  let rows = fresh.invalidations(recovery.operationId);
  assert.deepEqual(rows.map((row) => [row.phase, row.all_html, row.all_mutable, row.state]), [
    ['immediate', 1, 1, 'pending'],
    ['final', 1, 1, 'pending'],
  ]);
  assert.ok(sent.length > 0 && sent.every((request) => request.allMutable === true && request.allHtml === true));
  fresh.close();

  // Restart: the scope survives in SQLite and is retried by the next process.
  fail = false;
  sent.length = 0;
  const restarted = await open(ws, store, { dbPath, purger: failing, settleDelayMs: 0 });
  rows = restarted.invalidations(recovery.operationId);
  assert.ok(rows.every((row) => row.all_mutable === 1 && row.attempts >= 0));
  await restarted.runInvalidations({ wait: true, timeoutMs: 120000 });
  assert.ok(sent.length >= 2 && sent.every((request) => request.allMutable === true));
  assert.deepEqual(restarted.purgeLog().filter((e) => e.operationId === recovery.operationId).map((e) => [e.phase, e.allHtml, e.allMutable]), [
    ['immediate', true, true],
    ['final', true, true],
  ]);
  assert.equal((await restarted.status()).pendingInvalidations, 0);
  restarted.close();
});

test('ordinary commits never set all-mutable', async () => {
  const { calls, purger } = recorder();
  const { ws, publisher } = await querySetup({ purger });
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  const result = await publisher.publish({ pages: ['a'] });
  await publisher.runInvalidations({ wait: true });
  assert.ok(calls.length > 0);
  assert.ok(calls.every((request) => request.allMutable === undefined));
  assert.ok(publisher.invalidations(result.operationId).every((row) => row.all_mutable === 0));
  publisher.close();
});

test('forward-only migration: an existing database gains all_mutable (0) on its pending rows and purge_log', async () => {
  const ws = await makeWorkspace();
  const dbPath = dbIn(ws, 'old.sqlite');
  await mkdir(path.dirname(dbPath), { recursive: true });
  // The schema before this amendment, with one pending row and one audit row.
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL, phase TEXT NOT NULL, urls TEXT NOT NULL, all_html INTEGER NOT NULL, due_at INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, acked_at TEXT, target TEXT, UNIQUE (operation_id, phase));
    CREATE TABLE purge_log (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, urls TEXT NOT NULL, all_html INTEGER NOT NULL, phase TEXT NOT NULL, at TEXT NOT NULL, operation_id TEXT, invalidation_id INTEGER, purger TEXT, target TEXT);
    INSERT INTO invalidations (operation_id, phase, urls, all_html, due_at, state, target) VALUES ('op_${'1'.repeat(32)}', 'final', '["/a"]', 0, 0, 'pending', 'varnish x');
    INSERT INTO purge_log (site, urls, all_html, phase, at) VALUES ('local', '["/a"]', 0, 'immediate', '2026-11-01T00:00:00.000Z');
  `);
  raw.close();
  const db = openDatabase(dbPath);
  const pending = db.pendingInvalidations();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].all_mutable, 0);
  assert.deepEqual(db.purgeLog().map((e) => [e.urls, e.allHtml, e.allMutable]), [[['/a'], false, false]]);
  db.close();
  // Idempotent: opening again changes nothing.
  const again = openDatabase(dbPath);
  assert.equal(again.pendingInvalidations()[0].all_mutable, 0);
  again.close();
});

test('Varnish purger: all-mutable BAN first, then the other scopes; VCL templates carry X-Cache-Mutable and the ban', async () => {
  const sent = [];
  const purger = createVarnishPurger({
    endpoint: 'http://cache.test',
    token: 'x'.repeat(16),
    fetch: async (_url, init) => {
      sent.push({ ...init.headers });
      return new Response('', { status: 200 });
    },
  });
  await purger.purge({ urls: [], allHtml: true, allMutable: true });
  assert.deepEqual(sent.map((h) => [h['X-Ban-All-Mutable'] ?? null, h['X-Ban-All-Html'] ?? null]), [['1', null], [null, '1']]);
  sent.length = 0;
  await purger.purge({ urls: ['/query-index.json'] });
  assert.deepEqual(sent.map((h) => h['X-Ban-Path']), ['/query-index.json']);
  assert.ok(sent.every((h) => h['X-Ban-All-Mutable'] === undefined));
  const single = await renderVcl({ backendPort: 1, purgeToken: 'y'.repeat(16) });
  assert.match(single, /req\.http\.X-Ban-All-Mutable == "1"/);
  assert.match(single, /ban\("obj\.http\.X-Cache-Mutable == 1"\)/);
  assert.match(single, /set beresp\.http\.X-Cache-Mutable = "1"/);
  assert.match(single, /unset resp\.http\.X-Cache-Mutable/);
  const sites = await renderSitesVcl({ backendPort: 1, sites: [{ id: 'a', hosts: ['a.test'], purgeToken: 'z'.repeat(16) }] });
  assert.match(sites, /ban\("obj\.http\.X-Cache-Site == " \+ req\.http\.X-Ban-Site \+ " && obj\.http\.X-Cache-Mutable == 1"\)/, 'site-scoped');
  assert.match(sites, /set beresp\.http\.X-Cache-Mutable = "1"/);
});
