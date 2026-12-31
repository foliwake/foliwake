// The words of the dashboard about the sitemap (admin-ui/src/screens/live-change/sitemap-texts.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { noSitemapText, sitemapQuestionText } = await importSource('screens/live-change/sitemap-texts.ts');

const wider = (count, examples) => ({ sitemap: { wider: { count, examples, accept: 'sha256:x' }, isOff: false } });

test('a rollback that puts pages into the sitemap says how many, names the first and counts the rest', () => {
  const one = sitemapQuestionText(wider(1, ['/b']));
  assert.match(one.lead, /will name 1 page that it does not name now.*told of it:$/);
  assert.deepEqual([one.paths, one.rest], [['/b'], null]);
  const many = sitemapQuestionText(wider(25, ['/a', '/b']));
  assert.match(many.lead, /will name 25 pages/);
  assert.equal(many.rest, 'and 23 more.');
});

test('damaged live code is said; no question and an older server are silent', () => {
  assert.match(sitemapQuestionText({ sitemap: { wider: null, isOff: true } }).lead, /damaged.*without a sitemap/);
  for (const plan of [{ sitemap: { wider: null, isOff: false } }, { sitemap: null }, {}]) {
    assert.equal(sitemapQuestionText(plan), null);
  }
});

test('every reason for no sitemap has words, and one that is not known yet is shown', () => {
  for (const none of ['no-address', 'closed', 'no-pages', 'off', 'address-changed']) {
    assert.match(noSitemapText(none), /^[a-z].*\.$/, none);
  }
  assert.equal(noSitemapText('something-new'), 'something-new');
});
