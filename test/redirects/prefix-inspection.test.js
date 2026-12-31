import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { cleanupAll } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { configured, publishFirst } from './site.js';

after(cleanupAll);

const site = 'local';
const channel = 'preview';
const includeRedirects = true;

async function add(config, id, pagePath) {
  await writePage(config.contentRoot, id + '.md', { id, title: id, pagePath });
}

test('check and list count visible pairs while address tests show only the matching row', async (t) => {
  const access = 'version: 1\nallow: ["/**"]\ndeny: ["/new/hide", "/old/private"]\n';
  const { author, wait, table, config } = await configured(t, { access });
  for (const id of ['one', 'hide', 'private', 'two', 'three', 'four']) await add(config, id, '/new/' + id);
  await add(config, 'stay', '/old/two');
  await table('/old/*,/new/*,\n/old/three,/new,\n/old/four,/missing,\n/empty/*,/none/*,');
  await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  const expected = {
    pages: 1,
    examples: [{ source: '/old/one', destination: '/new/one' }],
    staying: ['/old/two'],
    exceptions: ['/old/three'],
    suppressed: ['/old/four'],
    pagesStaying: 1,
    exactWins: 1,
    omitted: 1,
  };
  const check = await author.redirects.check({ site, channel });
  assert.equal(check.omitted, 1);
  assert.deepEqual(check.problems.find((p) => p.code === 'REDIRECT_PREFIX').coverage, expected);
  assert.ok(check.problems.some((p) => p.code === 'REDIRECT_PREFIX_EMPTY'));
  assert.ok(check.problems.some((p) => p.code === 'REDIRECT_PREFIX_PAGES_STAY'));
  const list = await author.redirects.list({ site, channel, find: '/old/*' });
  assert.deepEqual(list.rows[0].coverage, expected);
  const addresses = ['one', 'two', 'three', 'four', 'hide', 'private'].map((part) => '/old/' + part);
  const { answers } = await author.redirects.testBatch({ site, channel, addresses });
  assert.deepEqual(
    answers.map((answer) => answer.status),
    [301, 200, 301, 404, 404, 404],
  );
  assert.equal(answers[0].match.pattern, '/old/*');
  assert.equal(Object.hasOwn(answers[0].match, 'coverage'), false);
  const single = await author.redirects.test({ site, channel, address: addresses[0] });
  assert.deepEqual(single, answers[0]);
  assert.doesNotMatch(JSON.stringify([check, list, answers]), /hide|private/);
});

test('a page leaving a prefix changes both the publication review and the rollback comparison', async (t) => {
  const { author, caller, wait, config, table, live, preview, get } = await publishFirst(t, '/*,/en/*,');
  await add(config, 'english', '/en/new');
  const next = await wait(await author.channels.preview({ site, pages: null, expect: { preview } }));
  const expect = { live, preview: next.siteRelease };
  const published = await wait(await author.channels.publish({ site, pages: ['english'], expect }));
  const request = { site, pages: ['new'], expect: { ...expect, live: published.siteRelease } };
  const review = await author.redirects.review({ ...request, unpublish: true });
  assert.equal(review.rows[0].before.coverage.pages, 0);
  assert.equal(review.rows[0].after.coverage.pages, 1);
  assert.equal(review.rows[0].after.coverage.pagesStaying, 1);
  const redirectReview = review.redirectReview;
  await wait(await author.channels.unpublish({ ...request, includeRedirects, redirectReview }));
  assert.equal((await get('/new')).headers.location, '/en/new');
  const admin = caller('admin');
  const rollback = await admin.channels.rollbackChanges({ site, to: published.siteRelease });
  assert.equal(rollback.redirects.changes, true);
  assert.deepEqual(rollback.redirects.rows[0].before.coverage, review.rows[0].after.coverage);
  assert.deepEqual(rollback.redirects.rows[0].after.coverage, review.rows[0].before.coverage);
  await table('/*,/en/*,\n/new,,410');
  const refreshed = await wait(
    await author.channels.preview({ site, pages: null, expect: { preview: expect.preview } }),
  );
  const changes = await author.redirects.list({ site, channel: 'changes' });
  assert.equal(changes.preview, refreshed.siteRelease);
  assert.ok(changes.rows.some((change) => change.after?.pattern === '/*'));
});

test('a restored exact replacement wins over the prefix without releasing another omitted exception', async (t) => {
  const { author, wait, config, table, get, live, preview } = await publishFirst(t);
  await add(config, 'other', '/other');
  await table('/*,/other,\n/new,,410\n/exception,/missing,');
  const refreshed = await wait(await author.channels.preview({ site, pages: null, expect: { preview } }));
  const previewId = refreshed.siteRelease;
  const published = await wait(
    await author.channels.publish({ site, pages: ['other'], expect: { preview: previewId } }),
  );
  assert.notEqual(published.siteRelease, live);
  const expect = { live: published.siteRelease, preview: previewId };
  const selection = { site, pages: ['new'], expect };
  const review = await author.redirects.review({ ...selection, unpublish: true });
  const prefix = review.rows.find((item) => item.after?.pattern);
  assert.deepEqual(prefix.after.coverage.exceptions, ['/new']);
  assert.deepEqual(prefix.after.coverage.suppressed, ['/exception']);
  const options = { includeRedirects, acceptRedirectOmissions: true, redirectReview: review.redirectReview };
  await wait(await author.channels.unpublish({ ...selection, ...options }));
  assert.equal((await get('/new')).status, 410);
  assert.equal((await get('/new/')).status, 410);
  assert.equal((await get('/exception')).status, 404);
  assert.equal((await get('/unrelated')).headers.location, '/other');
});

test('check puts problems first and skips folder advice for pages and omitted rows', async (t) => {
  const { author, table, wait } = await configured(t);
  await table('/new/*,/new,\n/old,/missing,\n/old/*,/new,\n/empty/*,/none/*,');
  await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  const check = await author.redirects.check({ site, channel });
  assert.deepEqual(
    check.problems.map((row) => row.code),
    ['REDIRECT_TARGET_MISSING', 'REDIRECT_PREFIX_EMPTY', 'REDIRECT_PREFIX', 'REDIRECT_PREFIX'],
  );
  assert.match(check.problems[1].fix, /exact row/);
  for (const row of check.problems.slice(2)) assert.doesNotMatch(row.fix, /exact row/);
});

test('a limited check with no verified pair never calls the folder empty', async (t) => {
  const { author, table, wait, config } = await configured(t);
  const names = Array.from({ length: 33 }, (_, i) => 'page-' + String(i).padStart(2, '0'));
  for (const name of names) await add(config, name, '/blog/' + name);
  const patterns = Array.from({ length: 1000 }, (_, i) => '/old-' + i + '/*.html,/blog/*,');
  const exceptions = names.slice(0, 32).map((name) => '/old-0/' + name + '.html,,410');
  await table([...patterns, ...exceptions].join('\n'));
  await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  const check = await author.redirects.check({ site, channel, limit: 1 });
  const [first] = check.problems;
  assert.equal(first.code, 'REDIRECT_PREFIX_PARTIAL');
  assert.match(first.fix, /At least 0 pages matched. Checked 32 candidates/);
  assert.equal(first.coverage.pagesAtLeast, true);
  assert.equal(first.coverage.candidatesChecked, 32);
  assert.equal(first.coverage.exactWins, 32);
  const next = await author.redirects.check({ site, channel, cursor: check.cursor, limit: 1 });
  assert.equal(next.problems[0].coverage.pages, 32);
  const hit = await author.redirects.test({ site, channel, address: '/old-0/page-32.html' });
  assert.equal(hit.destination, '/blog/page-32');
});
