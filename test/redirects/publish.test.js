import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { redirectKey } from '@foliwake/release-formats/redirect-object';

import { cleanupAll } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';

after(cleanupAll);

test('redirect-only publication, no-op and rollback without any page or code change', async (t) => {
  const { publisher, release, publish, table } = await workspace(t);
  const preview = committed(await publisher.preview());
  assert.equal((await release('preview')).rules.get('/old').status, 301);
  const pages = committed(await publisher.publish({ pages: ['new'] }));
  assert.equal((await release()).rules, undefined);
  const first = committed(await publish(preview));
  assert.equal((await publish(preview)).state, 'noop');
  await table('/old,/new,302');
  const next = committed(await publisher.preview({ pages: [], includeRedirects: true }));
  assert.equal((await publish(preview)).code, 'PUBLISH_PREVIEW_CHANGED');
  committed(await publish(next));
  const current = await release();
  assert.equal(current.rules.get('/old').status, 302);
  committed(await publisher.rollback({ to: first }));
  const old = await release();
  assert.equal(old.rules.get('/old').status, 301);
  assert.equal(current.sr.content_release, old.sr.content_release);
  assert.equal(current.sr.code_release, old.sr.code_release);
  committed(await publisher.rollback({ to: pages }));
  assert.equal((await release()).rules, undefined);
});

test('a rejected table leaves preview and live rules intact while pages keep moving', async (t) => {
  const { publisher, page, table, release, publish } = await workspace(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  const before = (await release()).sr;
  await table('/a,/b,\n/b,/a,');
  await page('second');
  const review = await publisher.preview();
  const id = committed(review);
  assert.equal(review.redirects.accepted, false);
  assert.equal(review.redirects.examples[0].code, 'REDIRECT_CYCLE');
  assert.deepEqual((await release('preview')).sr.redirects, before.redirects);
  const combined = await publish(id, ['second']);
  committed(combined);
  assert.equal(combined.redirects.accepted, false);
  const after = (await release()).sr;
  assert.notEqual(after.content_release, before.content_release);
  assert.deepEqual(after.redirects, before.redirects);
});

test('damage to a reviewed object cannot clear healthy live redirects when publishing pages', async (t) => {
  const { publisher, page, table, store, release, publish } = await workspace(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  const before = (await release()).sr;
  await page('second');
  await table('/later,/second,');
  const preview = committed(await publisher.preview());
  const reviewed = await release('preview');
  const key = redirectKey(reviewed.sr.redirects.digest, 'preview/');
  await store.putIfMatch(key, Buffer.from('broken'), (await store.get(key)).token);
  assert.equal((await publish(preview)).code, 'PUBLISH_REDIRECTS_INVALID');
  const result = await publish(preview, ['second']);
  committed(result);
  const { sr, rules } = await release();
  assert.notEqual(sr.content_release, before.content_release);
  assert.deepEqual(sr.redirects, before.redirects);
  assert.deepEqual([...rules.keys()], ['/old']);
  assert.equal(result.redirects.accepted, false);
  assert.match(result.redirects.message, /Kept live redirects.*damaged/);
});

test('missing targets are reported and omitted, taking a target off live always works', async (t) => {
  const { publisher, table, release, publish } = await workspace(t);
  await table('/old,/new,\n/dead,/missing,\n/gone,,410');
  const preview = await publisher.preview();
  const id = committed(preview);
  assert.equal(preview.redirects.omitted, 1);
  assert.equal(preview.redirects.examples[0].at.row, 3);
  assert.equal((await publish(id)).code, 'PUBLISH_BAD_REQUEST');
  const pages = await publish(id, ['new']);
  committed(pages);
  assert.equal(pages.redirects.accepted, false);
  assert.equal((await release()).rules, undefined);
  committed(await publish(id, [], { acceptRedirectOmissions: true }));
  assert.deepEqual([...(await release()).rules.keys()], ['/gone', '/old']);
  const result = await publisher.unpublish({ pages: ['new'] });
  committed(result);
  assert.equal(result.redirects.omitted, 1);
  assert.deepEqual([...(await release()).rules.keys()], ['/gone']);
});

test('selected preview keeps the table, a page wins and code keeps remaining rows', async (t) => {
  const { publisher, page, table, release, publish, prepareCode } = await workspace(t);
  await table('/old,/new,\n/gone,,410');
  committed(await publisher.preview());
  await table('/later,/new,');
  const selected = committed(await publisher.preview({ pages: ['new'] }));
  committed(await publish(selected, ['new']));
  assert.ok((await release()).rules.has('/old'));
  await page('old');
  committed(await publisher.publish({ pages: ['old'] }));
  assert.deepEqual([...(await release()).rules.keys()], ['/gone']);
  const previous = (await release()).sr.code_release;
  const promotion = await prepareCode('delivery:\n  csp: strict\n');
  committed(await publisher.promoteCode(promotion));
  assert.deepEqual([...(await release()).rules.keys()], ['/gone']);
  committed(await publisher.rollbackCode({ to: previous }));
  assert.deepEqual([...(await release()).rules.keys()], ['/gone']);
});

test('a migration copies only the reviewed bytes and a later empty review removes the table', async (t) => {
  const { publisher, table, publish, release, prepareCode } = await workspace(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  await table('/a,/new,308');
  const prepared = await prepareCode('delivery:\n  csp: strict\n');
  const preview = committed(await publisher.prepareMigration(prepared));
  await table('');
  committed(await publisher.commitMigration({ preview, sourceRevision: prepared.sourceRevision }));
  assert.equal((await release()).rules.get('/a').status, 308);
  const empty = committed(await publisher.preview());
  committed(await publish(empty));
  assert.equal((await release()).rules.size, 0);
});

test('a changed live table invalidates a review and a damaged rollback object refuses the rollback', async (t) => {
  const { publisher, release, store, initial, table, publish } = await workspace(t);
  const first = committed(await publish(committed(await publisher.preview()), ['new']));
  const { sr } = await release();
  await table('/later,/new,');
  const next = committed(await publisher.preview());
  committed(await publisher.rollback({ to: initial }));
  assert.equal((await publish(next)).code, 'PUBLISH_CONFLICT');
  const key = 'redirects/sha256/' + sr.redirects.digest.slice(7);
  const { token } = await store.get(key);
  await store.putIfMatch(key, Buffer.from('broken'), token);
  const damaged = await publisher.rollback({ to: first });
  assert.equal(damaged.code, 'PUBLISH_REDIRECTS_INVALID');
  assert.equal((await release()).rules, undefined);
});

test('unpublish can replace redirects with the reviewed table in the same release', async (t) => {
  const { publisher, page, table, release, publish } = await workspace(t);
  await page('replacement');
  committed(await publish(committed(await publisher.preview()), ['new', 'replacement']));
  await table('/old,/replacement,');
  const preview = committed(await publisher.preview());
  committed(await publisher.unpublish({ pages: ['new'], includeRedirects: true, expect: { preview } }));
  const { sr, rules } = await release();
  assert.equal(sr.operation.kind, 'unpublish');
  assert.equal(rules.get('/old').destination, '/replacement');
});

test('a migration with a broken table keeps live rules instead of promoting another preview', async (t) => {
  const { publisher, table, publish, release, prepareCode } = await workspace(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  await table('/pending,/new,');
  committed(await publisher.preview());
  await table('/broken,//example.org,');
  const prepared = await prepareCode('delivery:\n  csp: strict\n');
  const result = await publisher.prepareMigration(prepared);
  const preview = committed(result);
  assert.equal(result.redirects.accepted, false);
  committed(await publisher.commitMigration({ preview, sourceRevision: prepared.sourceRevision }));
  assert.deepEqual([...(await release()).rules.keys()], ['/old']);
});

test('an unsupported live origin cannot activate a redirect release', async (t) => {
  const { publisher, publish, release } = await workspace(t, async (channel) => channel === 'preview');
  const preview = committed(await publisher.preview());
  committed(await publisher.publish({ pages: ['new'] }));
  assert.equal((await publish(preview)).code, 'PUBLISH_REDIRECTS_UNSUPPORTED');
  assert.equal((await release()).rules, undefined);
});

test('publish rechecks the actual live pages when a reviewed target is outside the selection', async (t) => {
  const { publisher, page, release, publish } = await workspace(t);
  await page('other');
  const id = committed(await publisher.preview());
  const pages = await publish(id, ['other']);
  committed(pages);
  assert.equal(pages.redirects.accepted, false);
  assert.equal(pages.redirects.examples[0].code, 'REDIRECT_TARGET_MISSING');
  assert.equal((await release()).rules, undefined);
  assert.equal((await publish(id)).code, 'PUBLISH_BAD_REQUEST');
  committed(await publish(id, ['new']));
  assert.equal((await release()).rules.get('/old').destination, '/new');
});

test('migration retains live on omissions and a confirmed migration never reads a newer table at commit', async (t) => {
  const { publisher, table, publish, release, prepareCode } = await workspace(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  const prepared = await prepareCode('delivery:\n  csp: strict\n');
  await table('/unknown,/absent,\n/active,/new,');
  const preview = committed(await publisher.prepareMigration(prepared));
  const request = { preview, sourceRevision: prepared.sourceRevision };
  const result = await publisher.commitMigration(request);
  committed(result);
  assert.equal(result.redirects.accepted, false);
  assert.equal(result.redirects.omitted, 1);
  assert.deepEqual([...(await release()).rules.keys()], ['/old']);
  const next = await prepareCode('# confirmed\n');
  const reviewed = committed(await publisher.prepareMigration(next));
  await table('/unreviewed,/new,');
  committed(await publisher.commitMigration({ preview: reviewed, acceptRedirectOmissions: true }));
  assert.deepEqual([...(await release()).rules.keys()], ['/active']);
});

test('a concurrent unpublish cannot leave a redirect to a missing page after rebase', async (t) => {
  const { publisher, competing, release } = await workspace(t);
  committed(await publisher.publish({ pages: ['new'] }));
  const other = await competing(async (intent) => {
    if (intent.kind === 'content_publish' && !intent.rebase_count) {
      committed(await publisher.unpublish({ pages: ['new'] }));
    }
  });
  const preview = committed(await other.preview());
  const out = await other.publish({ pages: [], includeRedirects: true, expect: { preview } });
  assert.equal(out.code, 'PUBLISH_BAD_REQUEST', JSON.stringify(out));
  assert.equal(out.redirects.examples[0].code, 'REDIRECT_TARGET_MISSING');
  assert.equal((await release()).rules, undefined);
});

test('a full preview cannot overwrite a table concurrently refreshed by another publisher', async (t) => {
  const { publisher, competing, table, release } = await workspace(t);
  committed(await publisher.preview());
  await table('/slow,/new,');
  const other = await competing(async (intent) => {
    if (intent.rebase_count) return;
    await table('/fast,/new,');
    committed(await publisher.preview());
  });
  const out = await other.preview();
  assert.equal(out.code, 'PUBLISH_CONFLICT', JSON.stringify(out));
  assert.deepEqual([...(await release('preview')).rules.keys()], ['/fast']);
});

test('only a new answer on a channel asks its listeners, even when remaining rows move up', async (t) => {
  const calls = [];
  let ready = true;
  const { publisher, publish, page, table, release } = await workspace(t, async (channel) => {
    calls.push(channel);
    return ready;
  });
  await table('/first,/new,\n/second,,410');
  const original = committed(await publish(committed(await publisher.preview()), ['new']));
  assert.deepEqual(calls.splice(0), ['preview', 'live']);
  ready = false;
  await page('extra');
  committed(await publisher.preview());
  committed(await publisher.publish({ pages: ['extra'] }));
  await table('/second,,410');
  committed(await publish(committed(await publisher.preview())));
  assert.deepEqual([...(await release()).rules.keys()], ['/second']);
  committed(await publisher.unpublish({ pages: ['extra'] }));
  committed(await publisher.rollback({ to: original }));
  assert.deepEqual([...(await release()).rules.keys()], ['/first', '/second']);
  assert.deepEqual(calls, []);
});

test('a target removed while a migration waits does not block code or restore an outdated table', async (t) => {
  const { publisher, publish, page, table, release, prepareCode } = await workspace(t);
  await page('kept');
  await table('/old,/new,\n/other,/kept,');
  committed(await publish(committed(await publisher.preview()), ['new', 'kept']));
  await table('/pending,/kept,');
  const next = await prepareCode('# pending\n');
  const preview = committed(await publisher.prepareMigration({ ...next, remove: ['new'] }));
  committed(await publisher.unpublish({ pages: ['new'] }));
  const result = await publisher.commitMigration({ preview });
  committed(result);
  assert.equal(result.redirects.accepted, false);
  assert.match(result.redirects.message, /changed since review/);
  assert.deepEqual([...(await release()).rules.keys()], ['/other']);
});

test('a code-only release drops obsolete live targets without adopting pending rows', async (t) => {
  const { publisher, publish, page, table, release, prepareCode } = await workspace(t);
  await page('kept');
  await table('/old,/new,\n/stays,/kept,');
  committed(await publish(committed(await publisher.preview()), ['new', 'kept']));
  await table('/pending,/kept,');
  const next = await prepareCode('# removing a page\n');
  const preview = committed(await publisher.prepareMigration({ ...next, remove: ['new'] }));
  const result = await publisher.commitMigration({ preview, mayPublishRedirects: false });
  committed(result);
  assert.equal(result.redirects.accepted, false);
  assert.match(result.redirects.message, /permission/);
  assert.deepEqual([...(await release()).rules.keys()], ['/stays']);
});
