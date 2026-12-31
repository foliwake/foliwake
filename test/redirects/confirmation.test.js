import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { coreErrorOf } from '../core/helpers.js';
import { cleanupAll, dbIn, open, readJson } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { committed } from './publisher.js';
import { publishFirst } from './site.js';

after(cleanupAll);
const site = 'local';

async function selection(t) {
  const context = await publishFirst(t);
  const { author, config, wait, table, preview, live } = context;
  await writePage(config.contentRoot, 'story.md', { id: 'story', title: 'Story', pagePath: '/news/story' });
  await writePage(config.contentRoot, 'later.md', { id: 'later', title: 'Later', pagePath: '/later' });
  await table('/start,/news/story,\n/wait,/later,');
  const next = await wait(await author.channels.preview({ site, pages: null, expect: { preview } }));
  const expect = { live, preview: next.siteRelease };
  const select = { folders: ['/news'] };
  const changes = await author.channels.changes({ site, preview: expect.preview, select });
  const pages = changes.pages.map(({ id }) => id);
  assert.deepEqual(pages, ['story']);
  const review = await author.redirects.review({ site, expect, pages });
  assert.equal(review.omitted, 1);
  const options = { includeRedirects: true, acceptRedirectOmissions: true, redirectReview: review.redirectReview };
  return { ...context, expect, select, pages, options };
}

test('a folder uses its reviewed page set and a retry returns the same publication after live moves', async (t) => {
  const { author, wait, get, expect, select, options, store } = await selection(t);
  const request = { site, select, expect, ...options, idempotencyKey: 'publish-news' };
  const first = await author.channels.publish(request);
  assert.deepEqual(first.selected, [{ id: 'story', path: '/news/story' }]);
  const done = await wait(first);
  assert.deepEqual(done.accepted, { pages: true, redirects: true });
  assert.equal((await get('/start')).status, 301);
  assert.equal((await get('/wait')).status, 404);
  assert.equal((await get('/later')).status, 404);
  const retry = await author.channels.publish(request);
  assert.equal(retry.id, first.id);
  assert.deepEqual(retry.selected, first.selected);
  assert.deepEqual(await wait(retry), done);
  const changed = author.channels.publish({ ...request, redirectReview: '0'.repeat(64) });
  assert.equal((await coreErrorOf(changed)).coreError.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await readJson(store, 'refs/live.json')).site_release, done.siteRelease);
});

for (const interrupted of [false, true]) {
  const when = interrupted ? 'during recovery' : 'at commit';
  test('a confirmed publication losing its write ' + when + ' never rebases', async (t) => {
    const { config, store, expect, options, pages, get } = await selection(t);
    const cwd = config.codeRoot;
    const settings = { redirects: { supportsFormat: async () => true }, purger: null };
    const other = await open(cwd, store, { ...settings, dbPath: dbIn(cwd, 'other.sqlite') });
    t.after(() => other.close());
    let winner;
    class Stopped extends Error {}
    async function beforeCas(intent) {
      assert.equal(intent.rebase_count, 0);
      assert.equal(intent.redirect_selection.proof.token, options.redirectReview);
      winner = committed(await other.publish({ pages: ['later'] }));
      if (interrupted) throw new Stopped();
    }
    const publisher = await open(cwd, store, { ...settings, hooks: { beforeCas } });
    t.after(() => publisher.close());
    const request = { pages, ...options, expectLive: expect.live, expect: { preview: expect.preview } };
    let result;
    if (interrupted) {
      await assert.rejects(publisher.publish(request), Stopped);
      const recovering = await open(cwd, store, settings);
      t.after(() => recovering.close());
      const { operations } = await recovering.recover();
      [result] = operations;
    } else {
      result = await publisher.publish(request);
    }
    assert.ok(winner);
    assert.equal(result.code, 'PUBLISH_SUPERSEDED', JSON.stringify(result));
    assert.deepEqual(result.accepted, { pages: false, redirects: false });
    assert.equal((await readJson(store, 'refs/live.json')).site_release, winner);
    assert.equal((await get('/later')).status, 200);
    assert.equal((await get('/news/story')).status, 404);
    assert.equal((await get('/old')).status, 301);
  });
}
