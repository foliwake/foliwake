import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { createFilesystemStore, DATABASE_FILE } from '@foliwake/versioned-repository/store/filesystem';
import { coreHandler, RPC_BASE } from '../../dist/http/rpc.js';
import { coreRouter } from '../../dist/core/router.js';
import { withTimings } from '../../dist/observability/timings.js';
import { asRole, coreErrorOf } from '../core/helpers.js';
import { cleanupAll, readJson } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { configured, publishFirst } from './site.js';

after(cleanupAll);

const site = 'local';
const preview = { site, channel: 'preview' };
const counter = (name) => 'redirects.' + name + '.computations';

async function serverFor(t, runtime) {
  const grant = asRole('example', 'author');
  const handle = coreHandler({ runtime, basePath: RPC_BASE, grantOf: () => grant });
  const counts = {};
  function record({ totals }) {
    for (const [key, value] of Object.entries(totals)) counts[key] = (counts[key] ?? 0) + value;
  }
  const server = createServer((req, res) => withTimings('request', () => handle(req, res), record));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + RPC_BASE;

  async function page(name, input) {
    const body = JSON.stringify(input);
    const options = { method: 'POST', headers: { 'content-type': 'application/json' }, body };
    const procedure = name === 'rollback' ? 'channels.rollbackChanges' : 'redirects.' + name;
    const url = base + procedure;
    const response =
      name === 'review' ? await fetch(url, options) : await fetch(url + '?input=' + encodeURIComponent(body));
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer.error));
    const { data } = answer.result;
    return name === 'rollback' ? data.redirects : data;
  }

  return async function all(name, input, expected, label = name) {
    const start = performance.now();
    const key = counter(name);
    counts[key] = 0;
    let cursor;
    let pages = 0;
    let seen = 0;
    do {
      const answer = await page(name, { ...input, cursor });
      assert.equal(answer.total, expected);
      assert.equal(counts[key], 1, 'repeated ' + label);
      const rows = answer.problems ?? answer.rows;
      assert.equal(rows.length, Math.min(100, expected - seen));
      seen += rows.length;
      pages++;
      cursor = answer.cursor;
    } while (cursor);
    assert.equal(seen, expected);
    const elapsed = Math.round(performance.now() - start);
    t.diagnostic(`${label} in ${elapsed} ms for ${pages} pages, ${counts[key]} computation`);
  };
}

test('100,000 rows over HTTP require one computation per inspection across all pages', async (t) => {
  const { author, runtime, wait, table, store, config } = await configured(t);
  await writePage(config.contentRoot, 'other.md', { id: 'other', title: 'Other', pagePath: '/other' });
  const all = await serverFor(t, runtime);
  const initial = (await readJson(store, 'refs/live.json')).site_release;
  const moves = Array.from({ length: 100000 }, (_, i) => '/old-' + i + ',/' + (i % 2 ? 'new' : 'other') + ',');
  await table(moves.join('\n'));
  const first = await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  const expect = { live: initial, preview: first.siteRelease };
  const publish = { site, expect, pages: ['new', 'other'] };
  await all('review', publish, 100000, 'import');
  await all('list', preview, 100000);
  const next = await wait(await author.channels.publish({ ...publish, includeRedirects: true }));
  const live = next.siteRelease;
  await all('rollback', { site, before: live }, 100000);
  const remove = { site, expect: { ...expect, live }, pages: ['other'], unpublish: true };
  await all('review', remove, 100000, 'remove the target of half the rows');
  await table(moves.join('\n').replaceAll(/,\/(new|other),/g, ',/missing,'));
  await all('check', preview, 100000);
  await table(moves.join('302\n') + '302');
  const refresh = { site, pages: [], expect: { preview: first.siteRelease }, includeRedirects: true };
  const update = await wait(await author.channels.preview(refresh));
  const replace = { site, expect: { live, preview: update.siteRelease }, pages: [] };
  await all('review', replace, 100000, 'replace');
});

async function computations(name, expected, run) {
  let count;
  const answer = await withTimings('inspect', run, ({ totals }) => {
    count = totals[counter(name)] ?? 0;
  });
  assert.equal(count, expected, name);
  return answer;
}

async function stale(request) {
  const { coreError } = await coreErrorOf(request);
  assert.equal(coreError.code, 'CURSOR_STALE');
}

test('continuations recheck access, inputs, selections and both releases', async (t) => {
  const { author, caller, config, live, preview: id, wait } = await publishFirst(t, '/a,/new,\n/b,/new,');
  const list = { ...preview, limit: 1 };
  const first = await author.redirects.list(list);
  const next = { ...list, cursor: first.cursor };
  await computations('list', 0, () => author.redirects.list(next));
  await computations('list', 1, () => caller('admin').redirects.list(next));
  await computations('list', 1, () => stale(author.redirects.list({ ...next, find: 'b' })));
  const denied = await coreErrorOf(caller('ci').redirects.list(next));
  assert.equal(denied.coreError.code, 'ROLE_FORBIDS');
  config.privateValues.words.push('/b');
  const hidden = await computations('list', 1, () => author.redirects.list(next));
  assert.equal(hidden.rows[0].source, '<hidden>');

  const rollback = { site, before: live, limit: 1 };
  const plan = await author.channels.rollbackChanges(rollback);
  const earlier = { ...rollback, cursor: plan.redirects.cursor };
  await computations('rollback', 0, () => author.channels.rollbackChanges(earlier));
  await stale(caller('ci').channels.rollbackChanges(earlier));
  await computations('rollback', 1, () =>
    stale(author.channels.rollbackChanges({ site, to: live, cursor: earlier.cursor })),
  );

  const review = { site, pages: ['new'], unpublish: true, expect: { live, preview: id }, limit: 1 };
  const { cursor } = await author.redirects.review(review);
  await computations('review', 0, () => author.redirects.review({ ...review, cursor }));
  await computations('review', 1, () => stale(author.redirects.review({ ...review, cursor, unpublish: false })));
  await computations('review', 1, () =>
    stale(author.redirects.review({ ...review, cursor, unpublish: false, pages: [] })),
  );

  await wait(await author.channels.unpublish({ site, pages: ['new'], expect: { live } }));
  await computations('rollback', 1, () => stale(author.channels.rollbackChanges(earlier)));
  await computations('list', 1, () => stale(author.redirects.list(next)));
  const changed = await coreErrorOf(author.redirects.review({ ...review, cursor }));
  assert.equal(changed.coreError.code, 'REDIRECT_REVIEW_STALE');
});

test('a following page of a check notices an edited working file without reading unchanged ones again', async (t) => {
  const { author, table } = await publishFirst(t);
  const list = { ...preview, limit: 1 };
  await table('/x,/absent,\n/y,/absent,');
  const first = await author.redirects.check(list);
  assert.equal(first.total, 2);
  const more = { ...list, cursor: first.cursor };
  const second = await computations('check', 0, () => author.redirects.check(more));
  assert.equal(second.fingerprint, first.fingerprint);
  assert.equal(second.cursor, null);
  await table('/z,/absent,\n/y,/absent,');
  await computations('check', 1, () => stale(author.redirects.check(more)));
  const again = await computations('check', 1, () => author.redirects.check(list));
  assert.notEqual(again.fingerprint, first.fingerprint);
  await computations('check', 1, () =>
    stale(author.redirects.check({ ...list, cursor: again.cursor, channel: 'live' })),
  );
});

test('two sites with the same name and table never share a result', async (t) => {
  const rows = '/a,/new,\n/b,/new,';
  const one = await publishFirst(t, rows);
  const two = await publishFirst(t, rows);
  const list = { ...preview, limit: 1 };
  const first = await one.author.redirects.list(list);
  const next = { ...list, cursor: first.cursor };
  await computations('list', 0, () => one.author.redirects.list(next));
  await computations('list', 1, () => two.author.redirects.list(next).catch(() => null));
  two.config.privateValues.words.push('/b');
  const own = await two.author.redirects.list(list);
  const hidden = await computations('list', 0, () => two.author.redirects.list({ ...list, cursor: own.cursor }));
  assert.equal(hidden.rows[0].source, '<hidden>');
  const open = await computations('list', 0, () => one.author.redirects.list(next));
  assert.equal(open.rows[0].source, '/b');
});

// A store refuses files copied from another root, so the copy gets each object through its own store.
async function copyObjects(t, from, to) {
  const db = new DatabaseSync(path.join(from, DATABASE_FILE), { readOnly: true });
  const copy = createFilesystemStore({ root: to });
  t.after(() => copy.close());
  try {
    for (const { key, bytes, content_type: type } of db.prepare('SELECT * FROM objects').all()) {
      const put = await copy.putCreateOnly(key, bytes, type ?? undefined);
      assert.equal(put.status, 'created', key);
    }
  } finally {
    db.close();
  }
}

test('a copy of the storage or another state file of the same site never takes its kept result', async (t) => {
  const { author, config, runtime } = await publishFirst(t, '/a,/new,\n/b,/new,');
  await copyObjects(t, path.join(config.codeRoot, 'objects'), path.join(config.codeRoot, 'copy'));
  await copyFile(config.dbPath, config.dbPath + '.copy');
  function elsewhere(changed) {
    const settings = async () => ({ ...config, ...changed });
    const sites = async () => [await settings()];
    const moved = { ...runtime, sites, siteSettings: settings, freshSiteSettings: settings };
    return coreRouter.createCaller({ runtime: moved, grant: asRole('example', 'author') });
  }
  const list = { ...preview, limit: 1 };
  const first = await author.redirects.list(list);
  const next = { ...list, cursor: first.cursor };
  const kept = await computations('list', 0, () => author.redirects.list(next));
  const copy = elsewhere({ store: { ...config.store, bucket: 'copy' } });
  const own = await computations('list', 1, () => copy.redirects.list(next));
  assert.deepEqual(own, kept);
  const state = elsewhere({ dbPath: config.dbPath + '.copy' });
  assert.deepEqual(await computations('list', 1, () => state.redirects.list(next)), kept);
  await computations('list', 0, () => author.redirects.list(next));
});

test('preview evidence changes invalidate a continuation even with the same heads', async (t) => {
  const { config, author, live, preview } = await publishFirst(t, '/one,/absent,\n/two,/absent,');
  const input = { site, pages: [], expect: { live, preview }, limit: 1 };
  const { cursor } = await author.redirects.review(input);
  assert.ok(cursor);
  const db = new DatabaseSync(config.dbPath);
  try {
    db.exec(
      "UPDATE operations SET intent = json_set(intent, '$.redirect_omissions_digest', 'missing') " +
        "WHERE kind = 'preview'",
    );
  } finally {
    db.close();
  }
  const result = await computations('review', 1, () => coreErrorOf(author.redirects.review({ ...input, cursor })));
  assert.equal(result.coreError.code, 'PUBLISH_BAD_REQUEST');
});

test('invalid destination advice survives the free-text scrubber', async (t) => {
  const { author, table } = await publishFirst(t);
  await table('/x/*,/New/*,');
  const check = await author.redirects.check(preview);
  for (const [item] of [check.problems, check.examples]) {
    assert.equal(item.code, 'REDIRECT_TARGET_INVALID');
    assert.equal(item.fix, 'Use a lower-case page folder followed by a slash and a single star.');
  }
});
