// Lookups behind a real Varnish, with the rules for one site and for several (docs/contracts/releases-delivery.md
// §3.10): records and lists are kept under their whole address, a publication drops the current version alone, and a
// purge of everything mutable drops what a version answered too, so a withdrawal is seen at once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSitesOrigin } from '@foliwake/origin/server';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { startVarnish } from '../helpers/varnish.js';
import { done, lookupSite, recipe } from '../lookups/lookup-site.js';
import { request } from '../publish/delivery-origins.js';

const HOST = 'kitchen.example.com';
const TOKEN = 'a-purge-token-of-the-tests-0123456789';
const by = { requestedBy: 'test' };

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
    const sites = [{ id: 'local', store: site.store, liveHosts: [HOST, 'live'] }];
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
}
