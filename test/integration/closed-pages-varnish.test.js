// Pages with closed blocks behind Varnish, with the rules for one site and for several: every reader gets their own
// version, no copy is kept, and guests do not wait for each other. Real Varnish containers; needs Docker.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { createSitesOrigin } from '@foliwake/origin/server';
import { startVarnish } from '../helpers/varnish.js';
import { NEXT, SECRETS, clubSite, preview, reviewed, write } from '../publish/club-site.js';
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

/** Publishes the page as `page` and clears its stored copies, as a publication does. */
async function published(site, ask, page) {
  await write(site, page);
  await reviewed(site, await preview(site));
  const { status } = await ask('/', { 'X-Purge-Token': TOKEN, 'X-Ban-Path': '/quiz' }, 'BAN');
  assert.equal(status, 200);
}

for (const [name, rulesOf] of Object.entries(RULES)) {
  test(`${name}: no guest gets closed text while the page changes sides`, { timeout: 180_000 }, async (t) => {
    const { site, port: backendPort } = await slowClub(t);
    const varnish = await startVarnish({ backendPort, vcl: await rulesOf(backendPort) });
    t.after(() => varnish.remove());
    await varnish.waitForProbe();
    const port = Number(new URL(varnish.endpoint).port);
    const ask = (route, headers = {}, method = 'GET') =>
      request(port, route, { method, headers: { Host: HOST, ...headers } });

    let isOver = false;
    const readers = Array.from({ length: 8 }, async (_, n) => {
      const isMember = n % 2 === 1;
      const headers = isMember ? { Cookie: 'sid=member-session' } : {};
      for (let asked = 0; !isOver; asked += 1) {
        const answer = await ask(n < 4 ? '/quiz' : '/quiz.plain.html', headers);
        assert.equal(answer.status, 200);
        assert.ok(isMember || !isFull(answer), `guest ${n}, answer ${asked}: ${answer.headers.get('x-cache')}`);
      }
    });
    const changes = async () => {
      for (const text of ['one', 'two']) {
        await published(site, ask, { right: null, open: `Open ${text}` });
        await published(site, ask, { text: `${NEXT} ${text}` });
      }
    };
    await Promise.all([...readers, changes().finally(() => (isOver = true))]);
    assert.ok(isFull(await ask('/quiz', { Cookie: 'sid=member-session' })), 'the page is closed in the end');
  });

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
