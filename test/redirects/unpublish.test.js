import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { redirectKey } from '@foliwake/release-formats/redirect-object';
import { siteReleaseKey } from '@foliwake/versioned-repository/foliwake-records';
import { coreErrorOf } from '../core/helpers.js';
import { cleanupAll, open, readJson } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { committed, workspace } from './publisher.js';
import { configured, state } from './site.js';

after(cleanupAll);
const site = 'local';
const includeRedirects = true;

async function page(config, id, pagePath = '/' + id) {
  await writePage(config.contentRoot, id + '.md', { id, title: id, pagePath });
}

async function prepare(t, rows, options = {}) {
  const context = await configured(t, options);
  const { author, config, wait, table } = context;
  await page(config, 'bridge');
  await table('/old,/bridge,302');
  const first = await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  const initial = { site, pages: ['bridge', 'new'], includeRedirects, expect: { preview: first.siteRelease } };
  const { siteRelease: live } = await wait(await author.channels.publish(initial));
  await table(rows);
  const preview = await wait(await author.channels.preview({ ...initial, pages: [] }));
  const expect = { live, preview: preview.siteRelease };
  const request = { site, expect, pages: ['bridge'] };
  const review = (changes) => author.redirects.review({ ...request, unpublish: true, ...changes });
  const remove = (plan, changes) => {
    const proof = plan.redirectReview ? { redirectReview: plan.redirectReview } : {};
    const input = { ...request, includeRedirects, ...proof, ...changes };
    return author.channels.unpublish(input).then(wait);
  };
  return { ...context, request, review, remove, preview };
}

test('only taking the live page off with the table activates its saved redirect', async (t) => {
  const context = await prepare(t, '/bridge,/new,308');
  const { author, config, review, remove, request, preview, get, table } = context;
  assert.equal(preview.redirects.omitted, 1);
  assert.equal((await author.redirects.test({ site, channel: 'preview', address: '/bridge' })).status, 200);
  await table('/bridge,,410');
  const before = state(config);
  const tableOnly = await author.redirects.review({ ...request, pages: [] });
  assert.equal(tableOnly.rows[0].code, 'REDIRECT_SOURCE_OCCUPIED');
  assert.equal((await review({ pages: ['new'] })).rows[0].code, 'REDIRECT_SOURCE_OCCUPIED');
  const plan = await review();
  assert.equal(state(config), before);
  assert.equal(plan.omitted, 0);
  const [added, removed] = plan.rows;
  assert.equal(added.change, 'added');
  assert.equal(added.after.source, '/bridge');
  assert.equal(added.after.destination, '/new');
  assert.equal(added.after.at.row, 2);
  assert.equal(removed.removedIfPagesOnly, true);
  assert.match(preview.redirects.examples[0].fix, /take .*off live/i);
  const done = await remove(plan);
  assert.deepEqual(done.accepted, { pages: true, redirects: true });
  assert.equal(done.redirects.rows, 1);
  assert.equal(done.redirects.omitted, 0);
  assert.deepEqual(done.redirects.examples, []);
  const answer = await get('/bridge');
  assert.equal(answer.status, 308);
  assert.equal(answer.headers.location, '/new');
  assert.equal((await get('/bridge/')).status, 308);
  assert.equal((await get('/old')).status, 404);
});

test('a chain through the departing page ends on the replacement in a single response', async (t) => {
  const rows = '/old,/bridge?first#top,302\n/bridge,/middle,\n/middle,/new?last,308';
  const { review, remove, get } = await prepare(t, rows);
  const plan = await review();
  assert.equal(plan.omitted, 0);
  const change = plan.rows.find((row) => row.before?.source === '/old');
  assert.equal(change.change, 'replaced');
  assert.equal(change.removedIfPagesOnly, true);
  assert.equal(change.after.destination, '/new?last#top');
  assert.equal(change.after.at.row, 2);
  const done = await remove(plan);
  assert.equal(done.redirects.rows, 3);
  const answer = await get('/old');
  assert.equal(answer.status, 302);
  assert.equal(answer.headers.location, '/new?last#top');
  assert.equal((await get('/bridge')).headers.location, '/new?last');
});

test('when the target goes too, confirmation covers the missing targets and other omissions', async (t) => {
  const rows = '/bridge,/new,\n/old,/bridge,\n/lost,/missing,\n/keep,,410';
  const { review, remove, get } = await prepare(t, rows);
  const pages = ['bridge', 'new'];
  const plan = await review({ pages });
  assert.equal(plan.omitted, 3);
  const omitted = plan.rows.filter((row) => row.change === 'omitted');
  assert.ok(omitted.every((row) => row.code === 'REDIRECT_TARGET_MISSING'));
  assert.deepEqual(omitted.map((row) => row.at.row).sort(), [2, 3, 4]);
  const done = await remove(plan, { pages, acceptRedirectOmissions: true });
  assert.deepEqual(done.accepted, { pages: true, redirects: true });
  assert.equal(done.redirects.omitted, 3);
  assert.equal(done.redirects.rows, 1);
  assert.equal((await get('/bridge')).status, 404);
  assert.equal((await get('/old')).status, 404);
  assert.equal((await get('/keep')).status, 410);
});

test('confirmation for another selection cannot publish a newly available redirect', async (t) => {
  const { review, remove, get } = await prepare(t, '/bridge,/new,');
  const wrong = await review({ pages: ['new'] });
  const done = await remove(wrong, { acceptRedirectOmissions: true });
  assert.deepEqual(done.accepted, { pages: true, redirects: false });
  assert.equal((await get('/bridge')).status, 404);
});

test('a duplicate at an occupied address refuses the table and leaves page removal available', async (t) => {
  const { preview, review, remove, get } = await prepare(t, '/bridge,/new,\n/%62ridge,,410');
  assert.equal(preview.redirects.accepted, false);
  assert.equal(preview.redirects.examples[0].code, 'REDIRECT_DUPLICATE');
  assert.equal((await coreErrorOf(review())).coreError.category, 'refused');
  const done = await remove({});
  assert.deepEqual(done.accepted, { pages: true, redirects: false });
  assert.equal((await get('/bridge')).status, 404);
});

test('a move frees its old address only when published with the table', async (t) => {
  const { author, table, wait, config, request, get } = await prepare(t, '/old,/bridge,302');
  await page(config, 'bridge', '/moved');
  await table('/bridge,/moved,');
  const inputPreview = { site, pages: ['bridge'], expect: { preview: request.expect.preview }, includeRedirects };
  const next = await wait(await author.channels.preview(inputPreview));
  const expect = { live: request.expect.live, preview: next.siteRelease };
  const selection = { ...request, expect };
  const alone = await author.redirects.review({ ...selection, pages: [] });
  assert.equal(alone.rows[0].code, 'REDIRECT_SOURCE_OCCUPIED');
  assert.equal((await get('/bridge')).status, 200);
  const plan = await author.redirects.review(selection);
  assert.equal(plan.omitted, 0);
  const input = { ...selection, includeRedirects, redirectReview: plan.redirectReview };
  const done = await wait(await author.channels.publish(input));
  assert.deepEqual(done.accepted, { pages: true, redirects: true });
  assert.equal((await get('/bridge')).headers.location, '/moved');
  assert.equal((await get('/moved')).status, 200);
});

test('removing a draft from preview cannot activate its row when another page is taken off live', async (t) => {
  const { config, author, request, wait, review, remove, get, table } = await prepare(t, '/draft,,410\n/bridge,/new,');
  await page(config, 'draft');
  const { preview, live } = request.expect;
  const next = await wait(await author.channels.preview({ site, pages: ['draft'], expect: { preview } }));
  await table('/unreviewed,,410');
  const dropped = await wait(
    await author.channels.unpreview({ site, path: '/draft', expect: { preview: next.siteRelease } }),
  );
  const expect = { live, preview: dropped.siteRelease };
  const plan = await review({ expect });
  assert.equal(plan.omitted, 1);
  assert.equal(plan.rows[0].code, 'REDIRECT_SOURCE_OCCUPIED');
  assert.equal(plan.rows[0].at.row, 2);
  assert.equal(plan.rows[1].after.source, '/bridge');
  const done = await remove(plan, { expect, acceptRedirectOmissions: true });
  assert.equal(done.redirects.omitted, 1);
  assert.equal((await get('/draft')).status, 404);
  assert.equal((await get('/unreviewed')).status, 404);
  assert.equal((await get('/bridge')).headers.location, '/new');
});

test('a replacement never exposes a protected destination in review or on live', async (t) => {
  const access = 'version: 1\nallow: ["/**"]\ndeny: ["/new"]\n';
  const { review, remove, get } = await prepare(t, '/bridge,/new,', { access });
  const plan = await review();
  assert.equal(plan.omitted, 0);
  assert.deepEqual(plan.rows[0], { change: 'added', withheld: true });
  assert.doesNotMatch(JSON.stringify(plan), /\/new/);
  const done = await remove(plan);
  assert.equal(done.accepted.redirects, true);
  assert.equal((await get('/bridge')).status, 404);
});

test('a cycle exposed by removal refuses the replacement table but the page can still leave', async (t) => {
  const { review, remove, get } = await prepare(t, '/bridge,/old,\n/old,/bridge,');
  const { coreError } = await coreErrorOf(review());
  assert.match(coreError.message, /circle/);
  const done = await remove({}, { acceptRedirectOmissions: true });
  assert.deepEqual(done.accepted, { pages: true, redirects: false });
  assert.equal(done.redirects.examples[0].code, 'REDIRECT_CYCLE');
  assert.equal((await get('/bridge')).status, 404);
  assert.equal((await get('/old')).status, 404);
});

test('a remaining missing target still needs separate consent', async (t) => {
  const { review, remove, get } = await prepare(t, '/bridge,/new,\n/missing,/absent,');
  const plan = await review();
  assert.equal(plan.omitted, 1);
  const done = await remove(plan);
  assert.deepEqual(done.accepted, { pages: true, redirects: false });
  assert.equal((await get('/bridge')).status, 404);
});

for (const disappears of [false, true]) {
  const change = disappears ? 'the destination disappears' : 'an unrelated page changes';
  test('an unpinned unpublish rechecks the saved replacement after ' + change, async (t) => {
    const { publisher, competing, release, page, table } = await workspace(t);
    await page('bridge');
    committed(await publisher.publish({ pages: ['bridge', 'new'] }));
    await table('/bridge,/new,');
    const other = await competing(async (intent) => {
      if (intent.kind !== 'unpublish' || intent.rebase_count) return;
      await table('/bridge,,410');
      if (disappears) committed(await publisher.unpublish({ pages: ['new'] }));
      else {
        await page('extra');
        committed(await publisher.publish({ pages: ['extra'] }));
      }
    });
    const preview = committed(await other.preview());
    const done = await other.unpublish({ pages: ['bridge'], includeRedirects, expect: { preview } });
    committed(done);
    assert.deepEqual(done.accepted, { pages: true, redirects: !disappears });
    assert.equal(done.redirects.omitted, disappears ? 1 : 0);
    const { rules } = await release();
    if (disappears) {
      assert.equal(done.redirects.examples[0].code, 'REDIRECT_TARGET_MISSING');
      assert.equal(rules, undefined);
    } else {
      assert.equal(rules.get('/bridge').destination, '/new');
    }
  });
}

for (const [event, damaged] of [
  ['beforeCas', false],
  ['afterCas', false],
  ['beforeCas', true],
]) {
  const outcome = damaged ? 'drops a damaged replacement' : 'uses the confirmed replacement';
  test('recovery ' + outcome + ' after stopping at ' + event, async (t) => {
    const { config, store, request, review, table, get } = await prepare(t, '/bridge,/new,302');
    const { redirectReview } = await review();
    const { pages, expect } = request;
    const settings = { redirects: { supportsFormat: async () => true }, purger: null, settleDelayMs: 0 };
    class Stopped extends Error {}
    let prepared;
    const stop = (intent) => {
      prepared = intent.target.site_release;
      throw new Stopped();
    };
    const publisher = await open(config.codeRoot, store, { ...settings, hooks: { [event]: stop } });
    const input = {
      pages,
      expectLive: expect.live,
      expect: { preview: expect.preview },
      includeRedirects,
      redirectReview,
    };
    await assert.rejects(publisher.unpublish(input), Stopped);
    publisher.close();
    if (damaged) {
      const release = await readJson(store, siteReleaseKey(prepared));
      const key = redirectKey(release.redirects.digest);
      const { token } = await store.get(key);
      await store.putIfMatch(key, Buffer.from('damaged'), token);
    }
    await table('/bridge,,410');
    const recovering = await open(config.codeRoot, store, settings);
    t.after(() => recovering.close());
    const { operations } = await recovering.recover();
    assert.deepEqual(operations[0].accepted, { pages: true, redirects: !damaged });
    assert.equal(operations[0].redirects.omitted, 0);
    const response = await get('/bridge');
    assert.equal(response.status, damaged ? 404 : 302);
    if (!damaged) assert.equal(response.headers.location, '/new');
  });
}

test('a different preview owner of the same address cannot supply a replacement', async (t) => {
  const { request, author, config, wait, remove, review, get } = await prepare(t, '/bridge,,410');
  await page(config, 'bridge', '/moved');
  await page(config, 'new', '/bridge');
  const { live, preview } = request.expect;
  const next = await wait(await author.channels.preview({ site, pages: null, expect: { preview } }));
  const expect = { live, preview: next.siteRelease };
  const plan = await review({ expect });
  assert.equal(plan.omitted, 1);
  assert.equal(plan.rows[0].code, 'REDIRECT_SOURCE_OCCUPIED');
  const done = await remove(plan, { expect, acceptRedirectOmissions: true });
  assert.deepEqual(done.accepted, { pages: true, redirects: true });
  assert.equal((await get('/bridge')).status, 404);
});

test('a damaged record of occupied rows refuses review and cannot activate an edited source', async (t) => {
  const { config, review, remove, get, table } = await prepare(t, '/bridge,/new,');
  const plan = await review();
  const db = new DatabaseSync(config.dbPath);
  try {
    const update = db.prepare("UPDATE meta SET value = '[]' WHERE key LIKE 'redirect-occupied:%'").run();
    assert.equal(update.changes, 1);
  } finally {
    db.close();
  }
  await table('/bridge,,410');
  assert.match((await coreErrorOf(review())).coreError.message, /Preview the redirect table again/);
  const done = await remove(plan);
  assert.deepEqual(done.accepted, { pages: true, redirects: false });
  assert.equal((await get('/bridge')).status, 404);
});

test('an explicit slash row and a chain ending in a restored 410 keep their own answers', async (t) => {
  const { review, remove, get } = await prepare(t, '/bridge,,410\n/bridge/,/new,302\n/old,/bridge,');
  const plan = await review();
  assert.equal(plan.omitted, 0);
  const done = await remove(plan);
  assert.equal(done.redirects.rows, 3);
  assert.equal((await get('/bridge')).status, 410);
  assert.equal((await get('/bridge/')).status, 302);
  assert.equal((await get('/old')).status, 410);
});

test('confirmation covers the saved destination even with identical active rules and omission locations', async (t) => {
  const { request, wait, table, author, config, review, remove, get } = await prepare(t, '/bridge,/new,');
  await table('/bridge,,410');
  const { preview, live } = request.expect;
  const refresh = { site, pages: [], includeRedirects, expect: { preview } };
  const next = await wait(await author.channels.preview(refresh));
  const expect = { live, preview: next.siteRelease };
  const plan = await review({ expect });
  assert.equal(plan.rows[0].after.status, 410);
  // Simulate restoring the wrong occupied-row record without changing any other review input.
  const db = new DatabaseSync(config.dbPath);
  try {
    const intents = db
      .prepare("SELECT operation_id, intent FROM operations WHERE kind = 'preview' ORDER BY rowid")
      .all();
    const [, earlier, latest] = intents;
    const previous = JSON.parse(earlier.intent);
    const current = JSON.parse(latest.intent);
    assert.equal(previous.redirect_omissions_digest, current.redirect_omissions_digest);
    assert.notEqual(previous.redirect_occupied_digest, current.redirect_occupied_digest);
    current.redirect_occupied_digest = previous.redirect_occupied_digest;
    db.prepare('UPDATE operations SET intent = ? WHERE operation_id = ?').run(
      JSON.stringify(current),
      latest.operation_id,
    );
  } finally {
    db.close();
  }
  const changed = await review({ expect });
  assert.equal(changed.omitted, plan.omitted);
  assert.equal(changed.rows[0].after.destination, '/new');
  assert.notEqual(changed.redirectReview, plan.redirectReview);
  const done = await remove(plan, { expect, acceptRedirectOmissions: true });
  assert.deepEqual(done.accepted, { pages: true, redirects: false });
  assert.equal((await get('/bridge')).status, 404);
});
