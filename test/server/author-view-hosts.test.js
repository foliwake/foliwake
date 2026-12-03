// The author view (src/server/one-port/author-view.ts) reads source documents fresh as the visiting author, so it
// is served only on the plain preview host of a site. Branch hosts run the code a branch selects: the view is
// refused on both of their forms, as the preview listener's own router classifies them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import { createSitesOrigin } from '@foliwake/origin/server';

import { createAuthorView } from '../../dist/server/one-port/author-view.js';
import { routedPreviewSite } from '../../dist/server/one-port/origins.js';

const KEY = 'fwk_author-key';
const DOCUMENT = '1AbCdEfGhIjKlMnOpQrStUv';
const store = { get: async () => ({ status: 'missing' }) };
const originSite = (id, org) => ({
  id,
  store,
  org,
  previewBaseHost: `${id}.preview.localhost`,
  branchHostDomain: 'preview.localhost',
  authToken: `${id}-token-`.padEnd(40, 'x'),
});
const preview = createSitesOrigin({ channel: 'preview', sites: [originSite('mytest', 'default')], log: () => {} });
const sites = new Map([['mytest', { id: 'mytest', org: 'default', previewToken: 't'.repeat(43) }]]);
/** The preview site of a Host header, as the one-port server looks it up. */
const previewSite = (host) => routedPreviewSite(preview, sites, host);

const fakeCore = {
  authors: {
    view: async () => ({ html: '<p>the source, read now</p>', rendered: true, timings: { totalMs: 1 } }),
    viewMedia: async () => ({ mediaType: 'image/png', bytes: '' }),
  },
};

let server;
let port;
before(async () => {
  const handler = createAuthorView({
    runtime: {},
    gate: { accountOf: () => null, handOver: (_req, res) => res.writeHead(302).end() },
    grantOfKey: (key) => (key === KEY ? { kind: 'test' } : null),
    grantOfAccount: () => null,
    previewSite,
    callerOf: () => fakeCore,
  });
  server = http.createServer(
    (req, res) => void handler(req, res).catch((error) => res.writeHead(500).end(String(error))),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(() => new Promise((resolve) => server.close(resolve)));

/** The status of the author view on `host`, asked with the author's sign-in key. */
const statusOn = (host) =>
  new Promise((resolve, reject) => {
    const headers = { host, authorization: `Bearer ${KEY}` };
    const req = http.request(`http://127.0.0.1:${port}/_foliwake/view/${DOCUMENT}`, { headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });

test('the plain preview host serves the author view', async () => {
  assert.equal(await statusOn('mytest.preview.localhost:8080'), 200);
});

test('a readable branch host <name>.<site>.<preview domain> is refused', async () => {
  assert.equal(previewSite('feature.mytest.preview.localhost')?.id, 'mytest', 'the router sends it to the site');
  assert.equal(await statusOn('feature.mytest.preview.localhost:8080'), 404);
});

test('a branch host <branch>--<site>[--<org>].<domain> is refused', async () => {
  assert.equal(await statusOn('feature--mytest--default.preview.localhost:8080'), 404);
  assert.equal(await statusOn('feature--mytest.preview.localhost'), 404);
});
