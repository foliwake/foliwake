// The store demo, automated with the
// real CLI against a private SeaweedFS container, so step 6 can stop and
// restart the store without touching the shared one.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { SKIP_STORE, createAcceptanceEnv, startDedicatedStore } from './helpers.js';

describe('store demo', { skip: SKIP_STORE }, () => {
  let store;
  let acc;
  let live;
  let origin;
  let firstRelease;

  before(async () => {
    store = await startDedicatedStore();
    acc = await createAcceptanceEnv({ endpoint: store.endpoint });
  });

  after(async () => {
    await live?.stop();
    await acc?.dispose();
    await store?.remove();
  });

  const page = (pathname, headers = {}) => fetch(origin + pathname, { headers });

  test('1. init, publish three pages and serve the live site', async () => {
    assert.equal((await acc.cliJson('code', 'prepare')).result.state, 'done');
    const published = await acc.cliJson('publish', 'home', 'questions', 'help', '--wait');
    assert.equal(published.state, 'done');
    firstRelease = published.siteRelease;
    live = await acc.start(['serve', 'live', '--port', '0'], ['Live']);
    origin = live.urls.Live.replace(/\/$/, '');
    const html = await (await page('/')).text();
    assert.match(html, /data-env="live"/);
    assert.match(html, /\/code\/cd_[0-9a-f]{64}\/scripts\/components\.js/);
    for (const pathname of ['/questions', '/help']) assert.equal((await page(pathname)).status, 200, pathname);
  });

  test('2. publishing one edited page leaves the other edited page as a draft', async () => {
    const homeEtag = (await page('/')).headers.get('etag');
    await acc.workspace.replace('content/questions.md', 'Can I study offline?', 'Can I study on the bus?');
    await acc.workspace.replace('content/index.md', 'title: Learn at your own pace', 'title: Draft headline');
    assert.equal((await acc.cliJson('publish', 'questions', '--wait')).state, 'done');
    assert.match(await (await page('/questions')).text(), /Can I study on the bus\?/);
    const home = await page('/');
    assert.equal(home.headers.get('etag'), homeEtag, 'unchanged page keeps its ETag');
    assert.doesNotMatch(await home.text(), /Draft headline/);
  });

  test('3. an invalid selected page is refused and live is unchanged', async () => {
    const generation = (await acc.cliJson('site', 'status')).live.generation;
    await acc.workspace.replace('content/questions.md', 'name: accordion\n', 'name: accordion\ncolour: red\n');
    try {
      const result = await acc.cli('publish', 'questions');
      assert.equal(result.code, 1);
      assert.match(result.stdout, /COMPONENT_FIELD_UNKNOWN/);
      // A local-folder-only site still publishes without --expect, with a warning.
      assert.match(result.stderr, /Warning: publishing without --expect/);
      assert.equal((await acc.cliJson('site', 'status')).live.generation, generation);
    } finally {
      await acc.workspace.replace('content/questions.md', 'colour: red\n', '');
    }
  });

  test('4. rollback to the first release brings the earlier text back', async () => {
    const live = (await acc.cliJson('site', 'status')).live.site_release;
    const result = await acc.cli('release', 'rollback', firstRelease, '--expect', live, '--yes');
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^Rolled back to sr_[0-9a-f]+ \(sr_[0-9a-f]+, generation \d+\)/m);
    assert.match(await (await page('/questions')).text(), /Can I study offline\?/);
  });

  test('5. unpublish removes /help', async () => {
    assert.equal((await acc.cliJson('page', 'unpublish', '--latest-live', '--yes', 'help')).state, 'succeeded');
    assert.equal((await page('/help')).status, 404);
  });

  test('6. stopping the store gives a controlled 503; restarting brings the site back', async (t) => {
    await store.stop();
    const down = await page('/');
    assert.equal(down.status, 503);
    assert.equal(down.headers.get('cache-control'), 'no-store');
    assert.equal(down.headers.get('retry-after'), '30');
    await store.start();
    // SeaweedFS answers HTTP 500 for existing objects for a few seconds after a
    // restart; the origin keeps answering a controlled 503 until reads succeed.
    const startedAt = Date.now();
    let status;
    while ((status = (await page('/')).status) !== 200 && Date.now() - startedAt < 30000) {
      assert.equal(status, 503, 'only controlled 503s while the store warms up');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(status, 200, 'the running origin recovers without a restart');
    t.diagnostic(`origin served 200 again ${Date.now() - startedAt} ms after the store restarted`);
  });
});
