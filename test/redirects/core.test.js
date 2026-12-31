import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { coreErrorOf } from '../core/helpers.js';
import { cleanupAll } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { committed, workspace } from './publisher.js';
import { configured, publishFirst } from './site.js';

after(cleanupAll);

test('core checks selected rows, tests stored rules, compares releases and publishes a selection', async (t) => {
  const { caller, author, table, wait, get } = await configured(t);
  const site = 'local';
  const channel = 'preview';
  await table('/old,/new,301');
  const preview = await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  assert.equal(preview.redirects.rows, 1);
  const expect = { preview: preview.siteRelease };
  await wait(await author.channels.publish({ site, pages: ['new'], expect }));
  assert.equal((await get('/old')).status, 404);
  const changes = await author.channels.changes({ site, ...expect, detail: true });
  assert.deepEqual(changes.detail.redirects, { added: 1, removed: 0, changed: 0, live: 0, preview: 1 });
  const input = { site, pages: [], includeRedirects: true, expect };
  const denied = caller('author', () => false);
  assert.equal((await coreErrorOf(denied.channels.publish(input))).coreError.code, 'KEY_FORBIDS');
  assert.equal((await coreErrorOf(caller('ci').redirects.check({ site, channel }))).coreError.code, 'ROLE_FORBIDS');
  assert.equal((await coreErrorOf(caller('ci').channels.publish(input))).coreError.code, 'ROLE_FORBIDS');
  await table('/gone,,410\n/old,/new,308\n/wrong,/missing,');
  const check = await author.redirects.check({ site, channel });
  assert.equal(check.omitted, 1);
  assert.equal(check.examples[0].at.row, 4);
  const address = '/old/?x=1';
  const prior = await author.redirects.test({ site, channel, address });
  assert.equal(prior.status, 301);
  assert.equal(prior.destination, '/new?x=1');
  await wait(await author.channels.publish(input));
  assert.equal((await get('/old')).status, 301);
  const next = await wait(await author.channels.preview(input));
  const diff = await author.channels.changes({ site, preview: next.siteRelease, detail: true });
  assert.deepEqual(diff.detail.redirects, { added: 1, removed: 0, changed: 1, live: 1, preview: 2 });
  await wait(
    await author.channels.publish({ ...input, expect: { preview: next.siteRelease }, acceptRedirectOmissions: true }),
  );
  assert.equal((await author.redirects.test({ site, channel: 'live', address: '/gone' })).status, 410);
  assert.equal((await get('/old')).status, 308);
});

test('a code-only migration grant cannot change the live redirects', async (t) => {
  const { publisher, publish, prepareCode, release, table } = await workspace(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  await table('/other,/new,');
  const code = await prepareCode('# new code\n');
  const preview = committed(await publisher.prepareMigration(code));
  const result = await publisher.commitMigration({ preview, mayPublishRedirects: false });
  committed(result);
  assert.equal(result.redirects.accepted, false);
  assert.match(result.redirects.message, /permission/);
  assert.equal((await release()).sr.code_release, code.codeRelease);
  assert.deepEqual([...(await release()).rules.keys()], ['/old']);
});

test('code deploy releases with confirmed live omissions, pending edits and a reviewed replacement', async (t) => {
  const { table, get, deploy } = await publishFirst(t, '/old,/new,\n/missing,/absent,');
  const same = await deploy('ci', '# same\n');
  assert.equal(same.release.redirects.accepted, true);
  assert.equal(same.release.redirects.omitted, 1);
  await table('/next,/new,\n/missing,/absent,');
  const omitted = await deploy('admin', '# omissions\n');
  assert.equal(omitted.release.redirects.accepted, false);
  assert.match(omitted.release.redirects.message, /omitted/);
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/next')).status, 404);
  await table('/next,/new/?lang=en#top,308');
  const pending = await deploy('ci', '# pending\n');
  assert.equal(pending.release.redirects.accepted, false);
  assert.match(pending.release.redirects.message, /permission/);
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/next')).status, 404);
  const released = await deploy('admin', '# accepted\n');
  assert.equal(released.release.redirects.accepted, true);
  assert.equal((await get('/old')).status, 404);
  const answer = await get('/next');
  assert.equal(answer.status, 308);
  assert.equal(answer.headers.location, '/new?lang=en#top');
});

test('removing the setting shows a removal in preview and an author can publish it after CI', async (t) => {
  const { site, deploy, author, get, wait } = await publishFirst(t);
  const result = await deploy('ci', '', { settings: 'version: 1\n' });
  assert.equal(result.rebuild.redirects.rows, 0);
  assert.equal((await get('/old')).status, 301);
  const preview = result.previewRelease;
  const diff = await author.channels.changes({ site, preview, detail: true });
  assert.deepEqual(diff.detail.redirects, { added: 0, removed: 1, changed: 0, live: 1, preview: 0 });
  await wait(await author.channels.publish({ site, pages: [], includeRedirects: true, expect: { preview } }));
  assert.equal((await get('/old')).status, 404);
});

test('a stopped reserve cannot hold a preview, a page publication, an unpublish or a full rollback', async (t) => {
  const { site, caller, author, wait, table, get, live, preview, config, inventory } = await publishFirst(t);
  const admin = caller('admin');
  const wrong = { live: inventory.preview, preview: inventory.live };
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: wrong });
  const refresh = (id) => author.channels.preview({ site, pages: null, expect: { preview: id } }).then(wait);
  const same = await refresh(preview);
  assert.equal(same.redirects.accepted, true);
  await table('/other,/new,');
  await writePage(config.contentRoot, 'two.md', { id: 'two', title: 'Two', pagePath: '/two' });
  const fallback = await refresh(same.siteRelease);
  assert.equal(fallback.redirects.accepted, false);
  assert.match(fallback.redirects.message, /Kept/);
  const check = (address) => author.redirects.test({ site, address, channel: 'preview' });
  assert.equal((await check('/old')).status, 301);
  assert.equal((await check('/other')).status, 404);
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: { ...wrong, preview: inventory.preview } });
  const next = await refresh(fallback.siteRelease);
  const input = { site, pages: ['two'], includeRedirects: true, expect: { preview: next.siteRelease } };
  const pages = await wait(await author.channels.publish(input));
  assert.equal(pages.redirects.accepted, false);
  assert.match(pages.redirects.message, /Kept/);
  assert.equal((await get('/two')).status, 200);
  assert.equal((await get('/old')).status, 301);
  const remove = { site, pages: ['new'], expect: { live: pages.siteRelease } };
  const off = await wait(await author.channels.unpublish(remove));
  assert.equal((await get('/new')).status, 404);
  assert.equal((await get('/old')).status, 404);
  await wait(await admin.channels.rollback({ site, to: live, expect: { live: off.siteRelease } }));
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/two')).status, 404);
});

for (const operation of ['unpublish', 'code deploy']) {
  test('a damaged live object is left out and reported by ' + operation, async (t) => {
    const { site, live, store, author, wait, get, deploy } = await publishFirst(t);
    const release = await store.get('site-releases/' + live + '.json');
    const manifest = JSON.parse(release.body).redirects;
    const key = 'redirects/sha256/' + manifest.digest.slice(7);
    const { token } = await store.get(key);
    await store.putIfMatch(key, Buffer.from('broken'), token);
    assert.equal((await get('/old')).status, 503);
    const result =
      operation === 'unpublish'
        ? await wait(await author.channels.unpublish({ site, pages: ['new'], expect: { live } }))
        : (await deploy('ci', '# damaged\n')).release;
    assert.equal(result.redirects.accepted, false);
    assert.ok(result.redirects.errors > 0);
    assert.ok(result.warnings.includes(result.redirects.message));
    assert.match(result.redirects.message, /left out.*damaged/);
    assert.equal((await get('/new')).status, operation === 'unpublish' ? 404 : 200);
    assert.equal((await get('/old')).status, 404);
  });
}

test('code deploy rechecks live redirects when a new live listener fails', async (t) => {
  const { deploy, table, inventory, get } = await publishFirst(t);
  await table('/changed,/new,');
  const preview = inventory.preview;
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: { preview, live: preview } });
  const result = await deploy('admin', '# new listener\n');
  assert.equal(result.rebuild.redirects.accepted, true);
  assert.equal(result.release.redirects.accepted, false);
  assert.match(result.release.redirects.message, /live listener/);
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/changed')).status, 404);
});

test('an authorized deploy removing the setting leaves no redirect object on the release', async (t) => {
  const { deploy, store, get } = await publishFirst(t);
  const result = await deploy('admin', '', { settings: 'version: 1\n' });
  assert.equal(result.release.redirects.accepted, true);
  const release = await store.get('site-releases/' + result.siteRelease + '.json');
  assert.equal(Object.hasOwn(JSON.parse(release.body), 'redirects'), false);
  assert.equal((await get('/old')).status, 404);
});

test('CI can introduce the setting and leave the first readable table for an author', async (t) => {
  const { author, deploy, wait, table, get } = await configured(t, { settings: 'version: 1\n' });
  const site = 'local';
  const first = await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  await wait(await author.channels.publish({ site, pages: ['new'], expect: { preview: first.siteRelease } }));
  await table('/first,/new,');
  const result = await deploy('ci', '# first table\n');
  assert.equal(result.rebuild.redirects.rows, 1);
  assert.equal(result.release.redirects.accepted, false);
  assert.match(result.release.redirects.message, /permission/);
  assert.equal((await get('/new')).status, 200);
  assert.equal((await get('/first')).status, 404);
  const expect = { preview: result.previewRelease };
  await wait(await author.channels.publish({ site, pages: [], includeRedirects: true, expect }));
  assert.equal((await get('/first')).status, 301);
});
