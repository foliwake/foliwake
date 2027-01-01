// Pages with closed blocks behind Varnish, with the rules for one site and for several: every reader gets their own
// version, no copy is kept, and guests do not wait for each other. Real Varnish containers; needs Docker.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { createSitesOrigin } from '@foliwake/origin/server';
import { startVarnish } from '../helpers/varnish.js';
import { SECRETS, clubSite, preview, reviewed, write } from '../publish/club-site.js';
import { request } from '../publish/delivery-origins.js';
import { cleanupAll } from '../publish/helpers.js';
import { clubProvider } from '../publish/test-readers.js';

after(cleanupAll);

const HOST = 'club.example.com';
const TOKEN = 'a-purge-token-of-the-tests-0123456789';
const PROVIDER_MS = 200;
const isFull = ({ text }) => SECRETS.some((secret) => text.includes(secret));

const RULES = {
  'one site': (backendPort) => renderVcl({ backendPort, purgeToken: TOKEN }),
  'several sites': (backendPort) =>
    renderSitesVcl({ backendPort, sites: [{ id: 'local', hosts: [HOST], purgeToken: TOKEN }] }),
};

/** A live listener of the club's site whose provider takes its time. */
async function slowClub(t) {
  const site = await clubSite(t);
  await write(site, {});
  await reviewed(site, await preview(site));
  const provider = clubProvider();
  const readers = {
    async read(question) {
      await new Promise((resolve) => setTimeout(resolve, PROVIDER_MS));
      return provider.read(question);
    },
  };
  const sites = [{ id: 'local', store: site.store, liveHosts: [HOST, 'live'], readers }];
  const server = createSitesOrigin({ sites, log() {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { site, port: server.address().port };
}

for (const [name, rulesOf] of Object.entries(RULES)) {
  test(`${name}: 30 readers at once each get their version, as fast as one`, { timeout: 180_000 }, async (t) => {
    const { site, port: backendPort } = await slowClub(t);
    const varnish = await startVarnish({ backendPort, vcl: await rulesOf(backendPort) });
    t.after(() => varnish.remove());
    await varnish.waitForProbe();
    const { port } = new URL(varnish.endpoint);
    const ask = (route, headers = {}) => request(Number(port), route, { headers: { Host: HOST, ...headers } });

    for (const route of ['/quiz', '/quiz.plain.html']) {
      assert.equal((await ask(route)).status, 200);
      const start = performance.now();
      const answers = await Promise.all(
        Array.from({ length: 30 }, (_, n) => ask(route, n % 3 === 0 ? { Cookie: 'sid=member-session' } : {})),
      );
      const took = performance.now() - start;
      for (const [n, answer] of answers.entries()) {
        assert.deepEqual([answer.status, isFull(answer)], [200, n % 3 === 0], `${route} ${n}`);
        assert.equal(answer.headers.get('x-cache'), 'MISS');
      }
      // One after the other the twenty guests would take 4 seconds.
      assert.ok(took < 2500, `${route}: ${Math.round(took)} ms`);
    }

    // Other answers keep their rules: an ordinary page is stored, and so is this one without its closed blocks.
    await ask('/');
    assert.equal((await ask('/')).headers.get('x-cache'), 'HIT');
    await write(site, { right: null });
    await reviewed(site, await preview(site));
    await ask('/quiz');
    assert.equal((await ask('/quiz')).headers.get('x-cache'), 'HIT');
  });
}
