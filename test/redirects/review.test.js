import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { redirectKey } from '@foliwake/release-formats/redirect-object';
import { coreErrorOf } from '../core/helpers.js';
import { cleanupAll, readJson } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { configured, publishFirst, state } from './site.js';

after(cleanupAll);
const site = 'local';
const includeRedirects = true;
const codeOf = async (promise) => (await coreErrorOf(promise)).coreError.code;

async function refresh({ author, table, live, preview, wait }, text, pages = []) {
  await table(text);
  const input = { site, pages, includeRedirects, expect: { preview } };
  const result = await wait(await author.channels.preview(input));
  return { live, preview: result.siteRelease };
}

async function addPage({ config }, id) {
  await writePage(config.contentRoot, id + '.md', { id, title: id, pagePath: '/' + id });
}

async function damagePart(store, prefix, id) {
  const release = await readJson(store, prefix + 'site-releases/' + id + '.json');
  const root = await readJson(store, redirectKey(release.redirects.digest, prefix));
  assert.equal(root.parts.length, 2);
  const key = redirectKey(root.parts[0].digest, prefix);
  const { token } = await store.get(key);
  await store.putIfMatch(key, Buffer.from('broken'), token);
}

const repair = /redirect table.*damaged.*sync.*preview.*again/i;

test('review and preview explain how to rebuild a table with one damaged part', async (t) => {
  const context = await publishFirst(t, '/a,/new,\n/b,,410\n/archive/*,,410');
  const { store, author, wait, live, preview } = context;
  await damagePart(store, 'preview/', preview);
  const review = (id) => author.redirects.review({ site, pages: [], expect: { live, preview: id } });
  assert.match((await coreErrorOf(review(preview))).coreError.message, repair);
  await addPage(context, 'second');
  const result = await wait(await author.channels.preview({ site, pages: null, expect: { preview } }));
  assert.equal(result.redirects.accepted, false);
  assert.match(result.redirects.message, repair);
  assert.match((await coreErrorOf(review(result.siteRelease))).coreError.message, repair);
});

test('one damaged live part blocks review and a full recheck leaves out all redirects', async (t) => {
  const { store, author, wait, live, preview } = await publishFirst(t, '/a,/new,\n/b,,410\n/archive/*,,410');
  await damagePart(store, '', live);
  const request = { site, pages: [], expect: { live, preview } };
  const { coreError } = await coreErrorOf(author.redirects.review(request));
  assert.equal(coreError.code, 'PUBLISH_REDIRECTS_INVALID');
  assert.match(coreError.message, repair);
  const result = await wait(await author.channels.unpublish({ site, pages: ['new'], expect: { live } }));
  assert.match(result.redirects.message, repair);
  const release = await readJson(store, 'site-releases/' + result.siteRelease + '.json');
  assert.equal(release.redirects, undefined);
});

test('rollback compares the previous table and restores it even when pages and code match', async (t) => {
  const context = await publishFirst(t, '/old,/new,\n/gone,,410');
  const { author, live, caller, wait, get } = context;
  const expect = await refresh(context, '/old,/new,302\n/added,,410');
  const next = await wait(await author.channels.publish({ site, pages: [], includeRedirects, expect }));
  assert.deepEqual(next.accepted, { pages: false, redirects: true });
  const request = { site, before: next.siteRelease, limit: 2 };
  const plan = await author.channels.rollbackChanges(request);
  assert.deepEqual(plan.pages, []);
  assert.equal(plan.code.changes, false);
  assert.equal(plan.redirects.changes, true);
  assert.equal(plan.to, live);
  assert.equal(plan.redirects.total, 3);
  const [removed, added] = plan.redirects.rows;
  assert.equal(removed.before.source, '/added');
  assert.equal(added.after.source, '/gone');
  const cursor = plan.redirects.cursor;
  const last = await author.channels.rollbackChanges({ ...request, cursor });
  assert.equal(last.redirects.rows[0].before.status, 302);
  assert.equal(last.redirects.rows[0].after.status, 301);
  const ci = await caller('ci').channels.rollbackChanges(request);
  assert.equal(ci.redirects.complete, false);
  assert.deepEqual(ci.redirects.rows, []);
  await wait(await caller('admin').channels.rollback({ site, to: plan.to, expect: { live: plan.live } }));
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/gone')).status, 410);
  assert.equal((await get('/added')).status, 404);
  assert.equal(await codeOf(author.channels.rollbackChanges({ ...request, cursor })), 'CURSOR_STALE');
});

test('review uses stored omissions beyond examples plus the actual selection, without changing state', async (t) => {
  const context = await publishFirst(t, '/old,/new,\n/remove,,410');
  const { author, table, wait, get, config } = context;
  await addPage(context, 'second');
  const missing = Array.from({ length: 24 }, (_, i) => '/m' + i + ',/missing,');
  const text = [...missing, '/waiting,/second,', '/old,/new,302', '/added,,410'].join('\n');
  const expect = await refresh(context, text, null);
  await table('/unreviewed,,410');
  const before = state(config);
  const request = { site, expect, pages: [], limit: 20 };
  const first = await author.redirects.review(request);
  assert.equal(first.omitted, 25);
  assert.equal(first.total, 28);
  assert.equal(first.rows.length, 20);
  const last = await author.redirects.review({ ...request, cursor: first.cursor });
  assert.equal(first.redirectReview, last.redirectReview);
  assert.equal(last.cursor, null);
  assert.deepEqual(
    last.rows.slice(0, 5).map((row) => row.at.row),
    [22, 23, 24, 25, 26],
  );
  assert.deepEqual(
    last.rows.slice(5).map((row) => row.change),
    ['added', 'replaced', 'removed'],
  );
  const all = await author.redirects.review({ ...request, pages: ['second'] });
  assert.equal(all.omitted, 24);
  assert.notEqual(all.redirectReview, first.redirectReview);
  await author.redirects.list({ site, channel: 'changes' });
  await author.redirects.check({ site, channel: 'preview' });
  await author.channels.rollbackChanges({ site, to: expect.live });
  assert.equal(state(config), before);
  const publish = async (redirectReview) => {
    const proof = redirectReview ? { redirectReview } : {};
    const input = { site, expect, pages: [], includeRedirects, ...proof, acceptRedirectOmissions: true };
    const { id } = await author.channels.publish(input);
    return author.operations.wait({ site, id, until: 'commit', timeoutMs: 5000 });
  };
  for (const token of [undefined, all.redirectReview]) {
    const rejected = await publish(token);
    assert.equal(rejected.state, 'failed');
    assert.equal(rejected.result.accepted.redirects, false);
    assert.equal((await get('/old')).status, 301);
  }
  const done = await publish(first.redirectReview);
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.deepEqual(done.result.accepted, { pages: false, redirects: true });
  assert.equal(done.result.redirects.omitted, 25);
  assert.equal((await get('/old')).status, 302);
  assert.equal((await get('/added')).status, 410);
  assert.equal((await get('/unreviewed')).status, 404);
  assert.equal(await codeOf(author.redirects.review(request)), 'REDIRECT_REVIEW_STALE');
});

test('a stale confirmation cannot authorize a new omission or block a selected page', async (t) => {
  const context = await publishFirst(t);
  const { author, wait, get } = context;
  await addPage(context, 'second');
  await addPage(context, 'third');
  const expect = await refresh(context, '/other,/third,\n/omitted,/missing,', null);
  const all = await author.redirects.review({ site, expect, pages: ['third', 'second'] });
  const request = {
    site,
    expect,
    pages: ['second'],
    includeRedirects,
    acceptRedirectOmissions: true,
    redirectReview: all.redirectReview,
  };
  const partial = await wait(await author.channels.publish(request));
  assert.deepEqual(partial.accepted, { pages: true, redirects: false });
  assert.match(partial.redirects.message, /confirm again/);
  assert.equal((await get('/second')).status, 200);
  assert.equal((await get('/old')).status, 301);
  const { id } = await author.channels.publish({ ...request, pages: ['second', 'third'] });
  const stale = await author.operations.wait({ site, id, until: 'commit', timeoutMs: 5000 });
  assert.equal(stale.result.code, 'PUBLISH_SUPERSEDED');
  assert.equal((await get('/third')).status, 404);
});

test('a rejected table does not prevent publication of the selected pages', async (t) => {
  const context = await publishFirst(t);
  const { author, wait, get } = context;
  await addPage(context, 'second');
  const expect = await refresh(context, '/bad,//example.com,', null);
  const result = await wait(await author.channels.publish({ site, expect, pages: ['second'], includeRedirects }));
  assert.deepEqual(result.accepted, { pages: true, redirects: false });
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/second')).status, 200);
});

test('an empty table shows each removal and a combined unpublish has its own confirmation', async (t) => {
  const context = await publishFirst(t);
  const { author, wait, get } = context;
  const empty = await refresh(context, '');
  const request = { site, expect: empty, pages: [] };
  const removal = await author.redirects.review(request);
  assert.equal(removal.rows[0].change, 'removed');
  assert.equal(removal.rows[0].before.source, '/old');
  const expect = await refresh({ ...context, preview: empty.preview }, '/other,/new,\n/gone,,410');
  const pages = ['new'];
  const plan = await author.redirects.review({ site, expect, pages, unpublish: true });
  assert.equal(plan.omitted, 1);
  const input = {
    site,
    expect,
    pages,
    includeRedirects,
    acceptRedirectOmissions: true,
    redirectReview: plan.redirectReview,
  };
  const done = await wait(await author.channels.unpublish(input));
  assert.deepEqual(done.accepted, { pages: true, redirects: true });
  assert.equal((await get('/new')).status, 404);
  assert.equal((await get('/gone')).status, 410);
});

test('publication and rollback withhold closed sources and targets on both sides', async (t) => {
  const access = 'version: 1\nallow: ["/**"]\ndeny: ["/closed", "/new"]\n';
  const { author, table, wait, caller } = await configured(t, { access });
  await table('/closed/,,410\n/public,/new,\n/open,,410');
  const { siteRelease: preview } = await wait(
    await author.channels.preview({ site, pages: null, expect: { preview: null } }),
  );
  const { live } = await author.redirects.list({ site, channel: 'live' });
  const request = { site, expect: { live, preview }, pages: ['new'] };
  const plan = await author.redirects.review(request);
  assert.equal(plan.rows.filter((row) => row.withheld).length, 2);
  assert.doesNotMatch(JSON.stringify(plan), /closed|public|\/new/);
  const result = await wait(
    await author.channels.publish({ ...request, includeRedirects, redirectReview: plan.redirectReview }),
  );
  assert.deepEqual(result.accepted, { pages: true, redirects: true });
  const rollback = await author.channels.rollbackChanges({ site, to: live });
  assert.equal(rollback.redirects.rows.filter((row) => row.withheld).length, 2);
  const { pages, ...details } = rollback;
  assert.doesNotMatch(JSON.stringify(details), /closed|public|\/new/);
  assert.deepEqual(pages, [
    { id: 'new', path: '/new', livePath: '/new', title: 'New', change: 'removed', shared: null },
  ]);
  const readOnly = await caller('ci').channels.rollbackChanges({ site, to: live });
  assert.deepEqual(readOnly.pages, pages);
  assert.deepEqual(readOnly.redirects.rows, []);
  assert.equal(readOnly.redirects.complete, false);
});

test('a page-only preview keeps the earlier omissions when more rows become occupied', async (t) => {
  const context = await publishFirst(t);
  const { author, table, wait } = context;
  const missing = Array.from({ length: 23 }, (_, i) => '/missing-' + i + ',/later,');
  const previous = await refresh(context, [...missing, '/taken,,410'].join('\n'));
  await addPage(context, 'taken');
  await table('/unrelated,,410');
  const request = { site, pages: ['taken'], expect: { preview: previous.preview } };
  const next = await wait(await author.channels.preview(request));
  assert.equal(next.redirects.omitted, 24);
  const expect = { preview: next.siteRelease, live: previous.live };
  const plan = await author.redirects.review({ site, pages: ['taken'], expect });
  assert.equal(plan.omitted, 24);
  assert.equal(plan.rows[23].at.row, 25);
  assert.equal(plan.rows[23].code, 'REDIRECT_SOURCE_OCCUPIED');
  assert.equal(plan.rows[24].before.source, '/old');
  assert.doesNotMatch(JSON.stringify(plan), /unrelated/);
});
