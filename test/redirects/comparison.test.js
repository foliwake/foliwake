import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { codeFileKey, codeReleaseKey } from '@foliwake/versioned-repository/foliwake-records';
import { coreErrorOf } from '../core/helpers.js';
import { cleanupAll, readJson } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { publishFirst } from './site.js';

after(cleanupAll);
const site = 'local';

for (const file of ['shell', 'access.yaml']) {
  test('rollback is available with a damaged live ' + file, async (t) => {
    const { deploy, table, config, store, caller, live, wait, get } = await publishFirst(t);
    const access = 'version: 1\nallow: ["/**"]\ndeny: ["/closed"]\n';
    await table('/other,/new,');
    await writePage(config.contentRoot, 'new.md', { id: 'new', title: 'Updated', pagePath: '/new' });
    const next = await deploy('admin', '# changed\n', { access });
    const admin = caller('admin');
    const request = { site, to: live };
    const healthy = await admin.channels.rollbackChanges(request);
    assert.equal(healthy.code.changes, true);
    assert.equal(healthy.redirects.changes, true);
    assert.equal(healthy.redirects.complete, true);
    assert.equal(healthy.pages[0].title, 'New');
    const record = await readJson(store, codeReleaseKey(next.codeRelease));
    const key = codeFileKey(next.codeRelease, file === 'shell' ? record.shell : file);
    const { token } = await store.get(key);
    await store.putIfMatch(key, Buffer.from('damaged'), token);
    const plan = await admin.channels.rollbackChanges(request);
    assert.deepEqual(plan, {
      ...healthy,
      redirects: { changes: true, complete: false, rows: [], total: 0, cursor: null },
      pagesNow: file === 'shell' ? null : healthy.pagesNow, // the shell names the header and footer
    });
    await wait(await admin.channels.rollback({ site, to: plan.to, expect: { live: plan.live } }));
    assert.equal((await get('/old')).status, 301);
    assert.equal((await get('/other')).status, 404);
  });
}

test('the row limit leads the examples even with twenty earlier errors', async (t) => {
  const { table, author, preview, wait } = await publishFirst(t);
  await table(Array(100001).fill('invalid,/new,').join('\n'));
  const check = await author.redirects.check({ site, channel: 'preview' });
  const request = { site, expect: { preview }, pages: [], includeRedirects: true };
  const result = await wait(await author.channels.preview(request));
  for (const report of [check, result.redirects]) {
    assert.equal(report.errors, 100002);
    assert.match(report.examples[0].fix, /100,000 rows/);
  }
});

test('a page-only preview shares omission evidence and an older incomplete preview asks for a refresh', async (t) => {
  const missing = Array.from({ length: 24 }, (_, i) => '/missing-' + i + ',/later,');
  const { config, author, preview, live, wait } = await publishFirst(t, ['/old,/new,', ...missing].join('\n'));
  await writePage(config.contentRoot, 'extra.md', { id: 'extra', title: 'Extra', pagePath: '/extra' });
  const next = await wait(await author.channels.preview({ site, pages: ['extra'], expect: { preview } }));
  const request = { site, expect: { live, preview: next.siteRelease }, pages: ['extra'] };
  const plan = await author.redirects.review(request);
  assert.equal(plan.omitted, 24);
  assert.equal(plan.rows.at(-1).at.row, 26);
  const db = new DatabaseSync(config.dbPath);
  try {
    const records = db.prepare("SELECT intent FROM operations WHERE kind = 'preview'").all();
    const intents = records.map((row) => JSON.parse(row.intent));
    assert.equal(intents.length, 2);
    assert.ok(intents.every((intent) => !intent.redirect_omissions && intent.redirect_omissions_digest));
    assert.equal(intents[0].redirect_omissions_digest, intents[1].redirect_omissions_digest);
    const saved = db.prepare("SELECT value FROM meta WHERE key LIKE 'redirect-omissions:%'").all();
    assert.equal(saved.length, 1);
    assert.equal(JSON.parse(saved[0].value)[0].rows.length, 24);
    // Simulate a preview from a version that kept only the report's examples.
    db.exec("UPDATE operations SET intent = json_remove(intent, '$.redirect_omissions_digest') WHERE kind = 'preview'");
  } finally {
    db.close();
  }
  const { coreError } = await coreErrorOf(author.redirects.review(request));
  assert.equal(coreError.category, 'refused');
  assert.match(coreError.message, /Preview the redirect table again/);
});

test('a changed live table needs a new preview even when both head IDs are current', async (t) => {
  const { author, wait, live, preview, table } = await publishFirst(t);
  await table('/pending,,410');
  const next = await wait(await author.channels.preview({ site, expect: { preview }, pages: null }));
  const off = await wait(await author.channels.unpublish({ site, expect: { live }, pages: ['new'] }));
  const expect = { live: off.siteRelease, preview: next.siteRelease };
  const { coreError } = await coreErrorOf(author.redirects.review({ site, expect, pages: [] }));
  assert.equal(coreError.category, 'conflict');
  assert.match(coreError.message, /Live redirects changed.*Preview the redirect table again/);
});

test('review identifies which live rules a pages-only result would lose', async (t) => {
  const { config, author, wait, table, get, preview, live } = await publishFirst(t, '/taken,,410\n/stays,,410');
  await writePage(config.contentRoot, 'taken.md', { id: 'taken', title: 'Taken', pagePath: '/taken' });
  await table('/next,,410');
  const next = await wait(await author.channels.preview({ site, expect: { preview }, pages: null }));
  const request = { site, expect: { live, preview: next.siteRelease }, pages: ['taken'] };
  const plan = await author.redirects.review(request);
  const losses = plan.rows.filter((row) => row.removedIfPagesOnly);
  assert.deepEqual(
    losses.map((row) => row.before.source),
    ['/taken'],
  );
  assert.equal(plan.rows.find((row) => row.before?.source === '/stays').change, 'removed');
  const input = { ...request, includeRedirects: true, redirectReview: '0'.repeat(64) };
  const done = await wait(await author.channels.publish(input));
  assert.deepEqual(done.accepted, { pages: true, redirects: false });
  assert.equal((await get('/taken')).status, 200);
  assert.equal((await get('/stays')).status, 410);
  assert.equal((await get('/next')).status, 404);
});

test('a change in private values invalidates the visible list', async (t) => {
  const { author, config } = await publishFirst(t, '/one,,410\n/two,,410');
  const request = { site, channel: 'preview', limit: 1 };
  const list = await author.redirects.list(request);
  assert.equal(list.rows[0].source, '/one');
  config.privateValues.words.push('one');
  const hidden = await author.redirects.list(request);
  assert.doesNotMatch(JSON.stringify(hidden), /one/);
});

test('identical active rules keep distinct omissions', async (t) => {
  const first = '/one,,410\n/two,,410\n/missing,/absent,';
  const { author, preview, live, wait, table, store } = await publishFirst(t, first);
  const old = await author.redirects.review({ site, expect: { live, preview }, pages: [] });
  assert.equal(old.rows[0].at.row, 4);
  await table('/one,,410\n/two,,410\n\n/missing,/absent,');
  const refresh = { site, expect: { preview }, pages: [], includeRedirects: true };
  const next = await wait(await author.channels.preview(refresh));
  const expect = { live, preview: next.siteRelease };
  const plan = await author.redirects.review({ site, expect, pages: [] });
  const manifest = async (id) => (await readJson(store, 'preview/site-releases/' + id + '.json')).redirects;
  assert.deepEqual(await manifest(preview), await manifest(next.siteRelease));
  assert.equal(plan.total, 1);
  assert.equal(plan.rows[0].at.row, 5);
});
