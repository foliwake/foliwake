// Sitemaps behind a real Varnish that already keeps answers of an older engine, with each VCL the engine writes
// (config/varnish/*.vcl.template; docs/contracts/releases-delivery.md §3.7): from the moment it has the new
// configuration, no kept copy answers, and a way back and forth needs no purge. Needs Docker; without it these fail.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { SITEMAP_PASS_VCL } from '../../dist/cdn/varnish-sitemaps.js';
import { startVarnish } from '../helpers/varnish.js';

const T = { timeout: 120_000 };
const SITE = 'news';
const HOST = 'news.localhost';
const purgeToken = 'example-purge-token-a';
const TEMPLATES = {
  'single-site VCL': (backendPort) => renderVcl({ backendPort, purgeToken }),
  'multi-site VCL': (backendPort) =>
    renderSitesVcl({ backendPort, sites: [{ id: SITE, hosts: [HOST], purgeToken }] }),
};
const CODE_FILE = `/code/cd_${'a'.repeat(64)}/feed.xml`;

/** An origin that lets every answer be kept for an hour, as an older engine did with its sitemap; it counts them. */
async function keepingOrigin() {
  const asked = [];
  const server = http.createServer((req, res) => {
    const isProbe = req.url === '/__cache-probe';
    if (!isProbe) asked.push(req.url);
    const status = isProbe || req.url.startsWith('/gone') ? 404 : 200;
    // The multi-site VCL keeps an answer only when the origin names its site.
    const named = { 'X-Foliwake-Site': SITE };
    res.writeHead(status, { 'Cache-Control': 'public, max-age=0', 'CDN-Cache-Control': 'max-age=3600', ...named });
    res.end(`answer ${asked.length}`);
  });
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  return { asked, port: server.address().port, close: () => server.close() };
}

for (const [name, render] of Object.entries(TEMPLATES)) {
  describe(`a sitemap through Varnish, ${name}`, () => {
    let origin;
    let varnish;
    let now;
    let older;

    before(async () => {
      origin = await keepingOrigin();
      now = await render(origin.port);
      older = now.replace(`${SITEMAP_PASS_VCL}\n`, '');
      assert.notEqual(older, now);
      varnish = await startVarnish({ backendPort: origin.port, vcl: older });
      await varnish.waitForProbe();
    }, T);

    after(async () => {
      await varnish?.remove();
      origin?.close();
    });

    const ask = (pathname) =>
      new Promise((resolve, reject) => {
        const { port } = new URL(varnish.endpoint);
        const options = { host: '127.0.0.1', port, path: pathname, headers: { Host: HOST } };
        http
          .get(options, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ cache: res.headers['x-cache'], text: Buffer.concat(chunks).toString() }));
          })
          .on('error', reject);
      });
    const cachesOf = async (pathname) => [(await ask(pathname)).cache, (await ask(pathname)).cache];

    test('what the older configuration kept is never used, also after a way back and forth', T, async () => {
      const addresses = ['/old/map.xml', '/sitemap.xml?v=1', '/gone/sitemap-2.xml'];
      for (const address of addresses) assert.deepEqual(await cachesOf(address), ['MISS', 'HIT'], address);
      for (const vcl of [now, older, now]) {
        await varnish.reload(vcl);
        for (const address of addresses) {
          const earlier = origin.asked.length;
          const [first, second] = await cachesOf(address);
          if (vcl === older) assert.equal(second, 'HIT', `${address}: the older one keeps it again`);
          else assert.deepEqual([first, second, origin.asked.length - earlier], ['MISS', 'MISS', 2], address);
        }
      }
    });

    test('a page and a file of the code are still kept', T, async () => {
      await varnish.reload(now);
      for (const address of ['/a', CODE_FILE]) assert.deepEqual(await cachesOf(address), ['MISS', 'HIT'], address);
    });
  });
}
