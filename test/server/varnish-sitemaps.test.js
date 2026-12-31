// The rule for sitemaps in the Varnish configurations, as text (src/cdn/varnish-sitemaps.ts): which addresses it
// passes, and where it stands. What a real Varnish does with it is in test/integration/varnish-sitemaps.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RESERVED_PREFIXES } from '@foliwake/release-formats/constants';
import { isSitemapShaped } from '@foliwake/release-formats/query';
import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { NO_SITEMAP, SITEMAP_PASS_VCL, XML_ADDRESS } from '../../dist/cdn/varnish-sitemaps.js';

const isPassed = (url) => new RegExp(XML_ADDRESS).test(url) && !new RegExp(NO_SITEMAP).test(url);

test('every address the origin may answer as a sitemap is passed, with any query string', () => {
  for (const address of [
    '/sitemap.xml',
    '/sitemap-1.xml',
    '/news/sitemap-50000.xml',
    '/_a/b.c.xml',
    '/codes/map.xml',
  ]) {
    assert.ok(isSitemapShaped(address), address);
    for (const query of ['', '?', '?v=1', '?a=/code/x']) assert.ok(isPassed(address + query), address + query);
  }
});

test('code, media, pages and other files are looked up as before', () => {
  const others = ['/', '/a', '/a?next=/sitemap.xml', '/a.json', '/sitemap.xml.html', '/sitemapxml'];
  for (const address of [...others, ...RESERVED_PREFIXES.map((prefix) => `${prefix}/x/map.xml`)]) {
    assert.equal(isSitemapShaped(address), false, address);
    assert.equal(isPassed(address), false, address);
  }
});

test('both configurations have the rule once, after an asset has lost its prefix and before any lookup', async () => {
  const purgeToken = 'example-purge-token-a';
  const backend = { backendHost: 'foliwake', backendPort: 8080 };
  for (const vcl of [
    await renderVcl({ ...backend, purgeToken }),
    await renderSitesVcl({ ...backend, sites: [{ id: 'a', hosts: ['a.example'], purgeToken }] }),
  ]) {
    assert.equal(vcl.split(SITEMAP_PASS_VCL).length, 2);
    const at = vcl.indexOf(SITEMAP_PASS_VCL);
    assert.ok(vcl.indexOf('call asset_address;') < at);
    assert.ok(at < vcl.indexOf('return (hash);'));
  }
});
