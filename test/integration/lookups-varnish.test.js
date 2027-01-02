// Lookups behind a real Varnish, with the rules for one site and for several (docs/contracts/releases-delivery.md
// §3.10): records and lists are kept under their whole address, a publication drops the current version alone, and a
// purge of everything mutable drops what a version answered too, so a withdrawal is seen at once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSitesOrigin } from '@foliwake/origin/server';

import { createVarnishPurger, renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { startVarnish } from '../helpers/varnish.js';
import { done, lookupSite, recipe } from '../lookups/lookup-site.js';
import { withdraw } from '../lookups/publishing.js';
import { request } from '../publish/delivery-origins.js';

const HOST = 'kitchen.example.com';
const TOKEN = 'a-purge-token-of-the-tests-0123456789';
const by = { requestedBy: 'test' };

/** An origin and a real Varnish before it, for one test. */
async function cached(t, site, store, rulesOf) {
  const sites = [{ id: 'local', store, liveHosts: [HOST, 'live'] }];
  const server = createSitesOrigin({ sites, log() {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const backendPort = server.address().port;
  const varnish = await startVarnish({ backendPort, vcl: await rulesOf(backendPort) });
  t.after(() => varnish.remove());
  await varnish.waitForProbe();
  const port = Number(new URL(varnish.endpoint).port);
  const ask = (route, headers = {}, method = 'GET') =>
    request(port, route, { method, headers: { Host: HOST, ...headers } });
  return { varnish, ask };
}

const RULES = {
  'one site': (backendPort) => renderVcl({ backendPort, purgeToken: TOKEN }),
  'several sites': (backendPort) =>
    renderSitesVcl({ backendPort, sites: [{ id: 'local', hosts: [HOST], purgeToken: TOKEN }] }),
};

async function published(site, rows = null) {
  if (rows !== null) await site.writeRecipes(rows);
  const preview = await site.publisher.preview(by);
  done(preview);
  const expect = { preview: preview.siteRelease };
  done(await site.publisher.publish({ ...by, pages: [], collections: ['recipes'], expect }));
  return (await site.entry('live')).version;
}

for (const [name, rulesOf] of Object.entries(RULES)) {
  test(`${name}: answers are kept, and dropped when they change`, { timeout: 180_000 }, async (t) => {
    const site = await lookupSite({});
    t.after(() => site.close());
    const version = await published(site);
    const { ask } = await cached(t, site, site.store, rulesOf);
    const ban = (headers) => ask('/', { 'X-Purge-Token': TOKEN, ...headers }, 'BAN');
    /** Whether the origin was read for a request. */
    const isAsked = async (route) => {
      site.store.log.length = 0;
      const answer = await ask(route);
      return { ...answer, asked: site.store.log.length > 0 };
    };

    const current = '/data/recipes.json';
    const below = `/data/recipes/${version}/en/home`;
    const kept = [current, `${below}/soup.json`, `${below}.json`, `${below}.json?keys=soup,bread`];
    const texts = [];
    for (const route of kept) {
      const first = await isAsked(route);
      const second = await isAsked(route);
      assert.deepEqual([first.status, second.status, second.asked], [200, 200, false], route);
      assert.equal(second.text, first.text);
      texts.push(first.text);
    }
    assert.equal(new Set(texts).size, kept.length, 'a list is kept under its whole address');
    assert.notEqual((await ask(`${below}.json?keys=bread,soup`)).text, texts[3]);

    const next = await published(site, [recipe('soup', 'Changed')]);
    assert.equal((await ban({ 'X-Ban-Path': current })).status, 200);
    assert.equal(JSON.parse((await ask(current)).text).version, next);
    assert.equal((await isAsked(`${below}/soup.json`)).asked, false, 'the old version stays kept');

    assert.equal((await ban({ 'X-Ban-All-Mutable': '1' })).status, 200);
    assert.equal((await isAsked(`${below}/soup.json`)).asked, true, 'a withdrawal is seen at once');
  });
  test(`${name}: the publisher clears what it withdraws`, { timeout: 180_000 }, async (t) => {
    const site = await lookupSite({});
    t.after(() => site.close());
    const version = await published(site);
    const held = { isOn: false, reached: () => {}, release: null };
    const slow = {
      ...site.store,
      get: async (key, ...more) => {
        const object = await site.store.get(key, ...more);
        if (!held.isOn || !key.startsWith('lookups/files/')) return object;
        held.isOn = false;
        held.reached();
        await held.release;
        return object;
      },
    };
    const { varnish, ask } = await cached(t, site, slow, rulesOf);
    const purger = createVarnishPurger({ endpoint: varnish.endpoint, token: TOKEN });
    const hosted = { ...purger, purge: (scope) => purger.purge({ ...scope, hosts: [HOST] }) };
    await site.reopen({ purger: name === 'one site' ? purger : hosted, settleDelayMs: 500 });
    const below = `/data/recipes/${version}/en/home`;
    const kept = [`${below}/soup.json`, `${below}.json`, `${below}.json?keys=soup,bread`, '/data/recipes.json'];
    for (const route of kept) assert.equal((await ask(route)).status, 200);

    // A request for another language is at the storage while the version is withdrawn. It is answered, and kept by the
    // cache after the first purge; the last one, which comes a little later, drops it.
    let letGo;
    const reached = new Promise((resolve) => (held.reached = resolve));
    held.release = new Promise((resolve) => (letGo = resolve));
    held.isOn = true;
    const late = ask(`/data/recipes/${version}/de/home.json`);
    await reached;
    const withdrawal = await withdraw(site, [version]);
    done(withdrawal);
    letGo();
    assert.equal((await late).status, 200);
    assert.equal((await site.publisher.settleInvalidation(withdrawal.operationId)).pending, 0);
    const statuses = [];
    for (const route of [...kept, `/data/recipes/${version}/de/home.json`]) statuses.push((await ask(route)).status);
    assert.deepEqual(statuses, [410, 410, 410, 404, 410]);

    done(await withdraw(site, [version], { undo: true }));
    assert.equal((await ask(kept[0])).status, 200, 'a 410 is never kept');
  });
}
