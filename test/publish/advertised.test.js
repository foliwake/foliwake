// What a release may advertise (@foliwake/release-formats/advertised): open to anybody, not `noindex`, no header or
// footer; an access.yaml that cannot be used closes everything and is never taken for a missing one.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  accessRulesOf,
  isAdvertised,
  isNoindex,
  isOpenToAnybody,
  sitemapClosedProblem,
} from '@foliwake/release-formats/advertised';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { digestBytes } from '../../dist/shared/canonical.js';

const RULES = 'version: 1\nallow: ["/**"]\ndeny: ["/members/**"]\n';

function rulesOf(text) {
  const bytes = Buffer.from(text);
  return accessRulesOf(digestBytes(bytes), bytes);
}

const release = (facts = {}) => ({
  access: { state: 'none' },
  closedWithoutRules: false,
  fragments: new Set(),
  ...facts,
});

test('without access.yaml every page is open, except where the delivery closes pages without rules', () => {
  const access = accessRulesOf(null, null);
  assert.deepEqual(access, { state: 'none' });
  assert.equal(isAdvertised('/prices', undefined, release({ access })), true);
  assert.equal(isAdvertised('/prices', undefined, release({ access, closedWithoutRules: true })), false);
});

test('with access.yaml a page needs an allow and no deny, on every delivery', () => {
  const access = rulesOf(RULES);
  assert.equal(access.state, 'rules');
  for (const closedWithoutRules of [false, true]) {
    const facts = release({ access, closedWithoutRules });
    assert.equal(isAdvertised('/prices', undefined, facts), true);
    assert.equal(isAdvertised('/', undefined, facts), true);
    assert.equal(isAdvertised('/members', undefined, facts), false);
    assert.equal(isAdvertised('/members/anna', undefined, facts), false);
  }
  const narrow = release({ access: rulesOf('version: 1\nallow: ["/about"]\n') });
  assert.equal(isAdvertised('/about', undefined, narrow), true);
  assert.equal(isAdvertised('/prices', undefined, narrow), false, 'not allowed is closed');
});

test('a listed access.yaml that is missing, different or invalid closes every page and says why', () => {
  const bytes = Buffer.from(RULES);
  const other = digestBytes(Buffer.from('another file'));
  const cases = [
    [accessRulesOf(digestBytes(bytes), null), /access\.yaml is listed by the code release and missing/],
    [accessRulesOf(other, bytes), /access\.yaml does not match its digest/],
    [rulesOf('version: 1\nallow: /about\n'), /access\.yaml is invalid: .*must be a list of paths/],
    [rulesOf(''), /access\.yaml is invalid/],
  ];
  for (const [access, expected] of cases) {
    assert.equal(access.state, 'unreadable');
    assert.match(access.problem, expected);
    for (const closedWithoutRules of [false, true]) {
      const facts = release({ access, closedWithoutRules });
      assert.equal(isOpenToAnybody('/about', facts), false);
      assert.equal(isAdvertised('/about', undefined, facts), false);
      assert.match(sitemapClosedProblem(['/sitemap.xml'], facts), expected);
    }
  }
});

test('a page with `robots: noindex` is not advertised, though anybody may read it', () => {
  const facts = release();
  for (const robots of ['noindex', 'NoIndex', ' noindex, nofollow ', 'none', ['nofollow', 'noindex']]) {
    assert.equal(isAdvertised('/prices', { robots }, facts), false, JSON.stringify(robots));
  }
  for (const fields of [undefined, {}, { robots: '' }, { robots: [] }, { robots: 'nofollow' }, { topic: 'noindex' }]) {
    assert.equal(isNoindex(fields), false, JSON.stringify(fields));
    assert.equal(isAdvertised('/prices', fields, facts), true);
  }
  assert.equal(isOpenToAnybody('/prices', facts), true);
});

test('the header and footer pages of the site and of single pages are not advertised', () => {
  const entries = { '/': {}, '/nav': {}, '/shop': { metadata: { fields: { footer: '/shop/footer' } } } };
  const facts = release({ fragments: fragmentPaths({ header: '/nav' }, entries) });
  assert.equal(isAdvertised('/nav', undefined, facts), false);
  assert.equal(isAdvertised('/shop/footer', undefined, facts), false);
  assert.equal(isAdvertised('/shop', { footer: '/shop/footer' }, facts), true);
});

test('the sitemap needs no allow; a deny of its target or of one part closes it as a whole', () => {
  const routes = ['/sitemap.xml', '/sitemap-1.xml', '/sitemap-2.xml'];
  const closed = (text) => sitemapClosedProblem(routes, release({ access: rulesOf(text) }));
  assert.equal(closed('version: 1\nallow: ["/about"]\n'), null);
  assert.equal(closed(RULES), null);
  assert.match(closed('version: 1\nallow: ["/**"]\ndeny: ["/sitemap.xml"]\n'), /matches \/sitemap\.xml$/);
  assert.match(closed('version: 1\nallow: ["/**"]\ndeny: ["/sitemap-2.xml"]\n'), /matches \/sitemap-2\.xml$/);
  assert.match(closed('version: 1\nallow: ["/**"]\ndeny: ["/sitemap-*.xml"]\n'), /matches \/sitemap-1\.xml$/);
});

test('without access.yaml the sitemap is closed only where the delivery closes every page', () => {
  assert.equal(sitemapClosedProblem(['/sitemap.xml'], release()), null);
  assert.match(sitemapClosedProblem(['/sitemap.xml'], release({ closedWithoutRules: true })), /no access\.yaml/);
});
