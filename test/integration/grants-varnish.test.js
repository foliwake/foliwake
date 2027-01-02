// Signed grants behind Varnish, with the rules for one site and for several: an answer to a grant never comes from the
// cache and never goes into it. With rules from before grants a stored public page may come back, and it says nothing of
// a grant, so an app cannot take it for the full one. Real Varnish containers; needs Docker.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createReaderGrantVerifier, createSitesOrigin } from '@foliwake/origin/server';
import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { GRANT, ISSUER, PUBLIC_KEYS, RESULT, grantFor } from '../helpers/grant-fixture.js';
import { startVarnish } from '../helpers/varnish.js';
import { SECRETS, clubSite, preview, reviewed, write } from '../publish/club-site.js';
import { request } from '../publish/delivery-origins.js';
import { cleanupAll } from '../publish/helpers.js';

after(cleanupAll);

const HOST = 'club.example.com';
const TOKEN = 'a-purge-token-of-the-tests-0123456789';
const ADDRESSES = ['/quiz', '/quiz.plain.html'];
const GRANT_RULE = ' || req.http.X-Foliwake-Grant';
const isFull = ({ text }) => SECRETS.some((secret) => text.includes(secret));

const RULES = {
  'one site': (backendPort) => renderVcl({ backendPort, purgeToken: TOKEN }),
  'several sites': (backendPort) =>
    renderSitesVcl({ backendPort, sites: [{ id: 'local', hosts: [HOST], purgeToken: TOKEN }] }),
};

const published = async (site, page) => {
  await write(site, page);
  await reviewed(site, await preview(site));
};

/**
 * Varnish with `vcl` before the club's site. It holds the quiz page from before its blocks were closed, as a cache does
 * that was not cleared.
 */
async function behindVarnish(t, vclFor) {
  const site = await clubSite(t);
  await published(site, { right: null });
  const readerGrants = createReaderGrantVerifier({ issuer: ISSUER, keys: PUBLIC_KEYS });
  const sites = [{ id: 'local', store: site.store, liveHosts: [HOST, 'live'], readerGrants }];
  const server = createSitesOrigin({ sites, log() {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const backendPort = server.address().port;
  const varnish = await startVarnish({ backendPort, vcl: await vclFor(backendPort) });
  t.after(() => varnish.remove());
  await varnish.waitForProbe();
  const { port } = new URL(varnish.endpoint);
  const ask = async (route, headers = {}) => {
    const answer = await request(Number(port), route, { headers: { Host: HOST, ...headers } });
    return { ...answer, from: answer.headers.get('x-cache'), result: answer.headers.get(RESULT) };
  };
  for (const route of [...ADDRESSES, '/']) {
    await ask(route);
    assert.equal((await ask(route)).from, 'HIT', 'a public copy is stored');
  }
  await published(site, {});
  return ask;
}

for (const [name, rulesOf] of Object.entries(RULES)) {
  test(`${name}: an answer to a grant is neither taken from the cache nor stored`, { timeout: 180_000 }, async (t) => {
    const ask = await behindVarnish(t, rulesOf);
    const said = ({ status, from, result }) => [status, from, result];
    const assertStoredCopy = async (route) => {
      const guest = await ask(route);
      assert.deepEqual([...said(guest), isFull(guest)], [200, 'HIT', null, false], route);
    };
    for (const route of ADDRESSES) {
      const grant = await grantFor(route);
      const answers = await Promise.all(Array.from({ length: 30 }, () => ask(route, { [GRANT]: grant })));
      for (const answer of answers) assert.deepEqual([...said(answer), isFull(answer)], [200, 'MISS', 'full', true]);
      await assertStoredCopy(route);
      const other = await grantFor(route, { right: 'club.gold' });
      assert.deepEqual(said(await ask(route, { [GRANT]: other })), [403, 'MISS', 'other-right']);
      for (const junk of ['junk', '', [grant, grant]]) {
        assert.deepEqual(said(await ask(route, { [GRANT]: junk })), [403, 'MISS', 'refused'], JSON.stringify(junk));
      }
      await assertStoredCopy(route);
    }
    assert.deepEqual(said(await ask('/', { [GRANT]: await grantFor('/') })), [200, 'MISS', 'single']);
    await assertStoredCopy('/');
    const unseen = '/index.plain.html';
    assert.deepEqual(said(await ask(unseen, { [GRANT]: await grantFor(unseen) })), [200, 'MISS', 'single']);
    assert.deepEqual(said(await ask(unseen)), [200, 'MISS', null], 'the answer to a grant was not stored');
  });

  test(
    `${name}: rules from before grants give a stored page without the word \`full\``,
    { timeout: 180_000 },
    async (t) => {
      const ask = await behindVarnish(t, async (backendPort) => {
        const vcl = await rulesOf(backendPort);
        assert.equal(vcl.split(GRANT_RULE).length, 2);
        return vcl.replace(GRANT_RULE, '');
      });
      for (const route of ADDRESSES) {
        const answer = await ask(route, { [GRANT]: await grantFor(route) });
        assert.deepEqual([answer.status, answer.from, answer.result, isFull(answer)], [200, 'HIT', null, false]);
      }
    },
  );
}
