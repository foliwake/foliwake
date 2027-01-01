import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import { coreHandler, RPC_BASE } from '../../dist/http/rpc.js';
import { pinned } from '../../dist/core/redirects/read.js';
import { lookup } from '../../dist/core/redirects/test.js';
import { asRole, coreErrorOf } from '../core/helpers.js';
import { cleanupAll } from '../publish/helpers.js';
import { configured, publishFirst, state } from './site.js';

after(cleanupAll);
const site = 'local';
const preview = { site, channel: 'preview' };
const grant = asRole('example', 'author');
const codeOf = async (promise) => (await coreErrorOf(promise)).coreError.code;

test('POST answers in order, bounds the wire body, and writes neither an operation nor the list to logs', async (t) => {
  const { config, runtime, messages, preview: id } = await publishFirst(t, '/alias,/old,302\n/old,/new,\n/lost,,410');
  const handler = coreHandler({ runtime, basePath: RPC_BASE, grantOf: () => grant });
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + RPC_BASE + 'redirects.testBatch';
  const post = (body) => fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
  const before = state(config);
  const addresses = ['/lost', '/alias/?q=1', '/new', '/never-record-this', '/lost'];
  const body = JSON.stringify({ ...preview, addresses });
  const response = await post(body.padEnd(1_000_000));
  assert.equal(response.status, 200);
  const { answers, release } = (await response.json()).result.data;
  assert.equal(release, id);
  assert.deepEqual(
    answers.map((a) => a.status),
    [410, 302, 200, 404, 410],
  );
  assert.equal(answers[1].destination, '/new?q=1');
  assert.equal(answers[1].match.source, '/alias');
  assert.equal(answers[1].match.at.row, 2);
  assert.equal(answers[1].match.at.path, 'moves.csv');
  assert.equal((await post(body.padEnd(1_000_001))).ok, false);
  assert.equal((await fetch(url)).ok, false);
  assert.equal((await post(JSON.stringify({ ...preview, addresses: Array(1001).fill('/a') }))).ok, false);
  assert.equal(state(config), before);
  assert.doesNotMatch(messages.join(' '), /never-record-this/);
});

test('one pinned read for 1,000 addresses, no extra read on hits, no lost hits on damage', async (t) => {
  const { runtime, author, caller, store } = await publishFirst(t);
  const reads = await pinned({ runtime, grant }, preview);
  const keys = [];
  const { readBounded } = reads.store;
  reads.store.readBounded = (...args) => {
    keys.push(args[0]);
    return readBounded(...args);
  };
  const { resolve } = lookup(reads, 'preview');
  assert.equal((await resolve('/new')).status, 200);
  assert.deepEqual(keys, []);
  const answers = await Promise.all(Array.from({ length: 1000 }, () => resolve('/old')));
  assert.ok(answers.every((a) => a.status === 301));
  assert.equal(keys.length, 1);
  const batch = (addresses) => author.redirects.testBatch({ ...preview, addresses });
  const full = await batch(Array(1000).fill('/old'));
  assert.equal(full.answers.length, 1000);
  assert.ok(full.answers.every((a) => a.release === full.release));
  assert.equal(await codeOf(batch(Array(1000).fill('/' + 'é'.repeat(500)))), 'INVALID_INPUT');
  const denied = caller('ci').redirects.testBatch({ ...preview, addresses: ['/old'] });
  assert.equal(await codeOf(denied), 'ROLE_FORBIDS');
  const { token } = await store.get(keys[0]);
  await store.putIfMatch(keys[0], Buffer.from('broken'), token);
  const mixed = await batch(['/new', '/old']);
  assert.deepEqual(
    mixed.answers.map((a) => a.status),
    [200, 503],
  );
});

test('check pages include later errors and reject edits with identical diagnostics', async (t) => {
  const { table, author } = await publishFirst(t);
  await table(Array(27).fill('invalid,/new,').join('\n'));
  const check = (cursor) => author.redirects.check({ ...preview, limit: 20, cursor });
  const first = await check();
  assert.equal(first.total, 27);
  assert.equal(first.problems.length, 20);
  assert.deepEqual(
    first.skipped.map((s) => s.stage),
    ['duplicates', 'chains', 'targets', 'object'],
  );
  assert.ok(first.skipped.every((s) => s.reason));
  const last = await check(first.cursor);
  assert.equal(last.cursor, null);
  assert.deepEqual(
    last.problems.map((p) => p.at.row),
    [22, 23, 24, 25, 26, 27, 28],
  );
  await table(Array(27).fill('different,/new,').join('\n'));
  assert.equal(await codeOf(check(first.cursor)), 'CURSOR_STALE');
  await table('/a,/a,\n/b,/b,');
  const cycles = await check();
  assert.deepEqual(
    cycles.problems.map((p) => p.code),
    ['REDIRECT_CYCLE', 'REDIRECT_CYCLE'],
  );
  assert.deepEqual(
    cycles.skipped.map((s) => s.stage),
    ['targets', 'object'],
  );
});

test('access checks include both ends, slash aliases, search and comparisons', async (t) => {
  const access = 'version: 1\nallow: ["/**"]\ndeny: ["/closed", "/new"]\n';
  const { table, author, wait } = await configured(t, { access });
  await table('/closed/,,410\n/public,/new,\n/open,,410');
  await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  await table('/closed/,,410\n/public,/new,\n/another,/new#section,');
  const check = await author.redirects.check(preview);
  assert.equal(check.notes, 1);
  assert.deepEqual(check.tables, [{ source: 'content', path: 'moves.csv', tab: null }]);
  assert.doesNotMatch(JSON.stringify(check), /closed|private|another|public|\/new/);
  const addresses = ['/public', '/new', '/closed/', '/closed'];
  const batch = await author.redirects.testBatch({ ...preview, addresses });
  assert.ok(batch.answers.every((a) => a.reason === 'absent' && !a.match));
  for (const address of addresses) {
    const one = await author.redirects.test({ ...preview, address });
    assert.equal(one.status, 404);
  }
  for (const channel of ['preview', 'changes']) {
    const list = await author.redirects.list({ site, channel });
    assert.equal(list.total, 1);
    assert.equal(list.withheld, 2);
    assert.doesNotMatch(JSON.stringify(list), /closed|public|\/new/);
    const found = await author.redirects.list({ site, channel, find: 'new' });
    assert.deepEqual([found.total, found.withheld], [0, 2]);
  }
  assert.equal((await author.redirects.list({ site, channel: 'live' })).withheld, 0);
});

test('list pins both releases and check pins the chosen release across 20,000 rows', async (t) => {
  const { table, author, wait, preview: id } = await publishFirst(t);
  await table(Array.from({ length: 20000 }, (_, i) => '/old-' + i + ',/absent,').join('\n'));
  const check = await author.redirects.check({ ...preview, limit: 1 });
  assert.equal(check.omitted, 20000);
  const expect = { preview: id };
  const request = { site, expect, pages: [], includeRedirects: true };
  const omitted = await wait(await author.channels.preview(request));
  assert.equal(await codeOf(author.redirects.check({ ...preview, cursor: check.cursor })), 'CURSOR_STALE');
  await table(Array.from({ length: 20000 }, (_, i) => '/old-' + i + ',,410').join('\n'));
  const next = await wait(await author.channels.preview({ ...request, expect: { preview: omitted.siteRelease } }));
  const first = await author.redirects.list({ ...preview, limit: 1 });
  assert.equal(first.total, 20000);
  assert.equal(first.rows[0].source, '/old-0');
  const second = await author.redirects.list({ ...preview, limit: 1, cursor: first.cursor });
  assert.equal(second.rows[0].source, '/old-1');
  assert.equal(second.rows[0].at.row, 3);
  await wait(await author.channels.publish({ ...request, expect: { preview: next.siteRelease } }));
  assert.equal(await codeOf(author.redirects.list({ ...preview, cursor: first.cursor })), 'CURSOR_STALE');
  assert.equal(await codeOf(author.redirects.check({ ...preview, cursor: check.cursor })), 'CURSOR_STALE');
});

test('testing a prefix address never enumerates the pinned pages for coverage', async (t) => {
  const { runtime } = await publishFirst(t, '/old/*,/*,');
  const reads = await pinned({ runtime, grant }, preview);
  const entries = new Proxy(reads.release.cr.entries, {
    ownKeys() {
      assert.fail('A single address needs only point lookups');
    },
  });
  const release = { ...reads.release, cr: { entries } };
  const { resolve } = lookup({ ...reads, release }, 'preview');
  const hit = await resolve('/old/New');
  assert.equal(hit.match.pattern, '/old/*');
  assert.equal(hit.destination, '/new');
  assert.equal(Object.hasOwn(hit.match, 'coverage'), false);
});
