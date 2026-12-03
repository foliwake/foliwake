// `/_foliwake/view/<document>` on a preview host over HTTP (src/server/one-port/author-view.ts), with the real
// core view of test/core/authors-view-site.js behind it (fake Drive and Docs over loopback, no latency): who may
// see a view (a sign-in key, the hand-over cookie's account; never the shared preview password), the page and
// its image, the private headers, branch hosts and unknown addresses.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { createSitesOrigin } from '@foliwake/origin/server';

import { requireSiteAccess } from '../../dist/core/grants.js';
import { viewDocument, viewImage } from '../../dist/core/authors/view.js';
import { createAuthorView } from '../../dist/server/one-port/author-view.js';
import { routedPreviewSite } from '../../dist/server/one-port/origins.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { PNG } from '../plugins/google-drive-markdown/helpers.js';
import { authorsViewSite } from '../core/authors-view-site.js';
import { asRole } from '../core/helpers.js';

const KEY = 'fwk_author-key-of-the-extension';

/** The preview site of a Host header by the preview listener's own routing (branch hosts included). */
function routedSites(site) {
  const store = { get: async () => ({ status: 'missing' }) };
  const hosts = { previewBaseHost: `${site}.preview.test`, branchHostDomain: 'preview.test' };
  const origin = { id: site, store, org: 'acme', ...hosts, authToken: 'a'.repeat(40) };
  const preview = createSitesOrigin({ channel: 'preview', sites: [origin], log: () => {} });
  const sites = new Map([[site, { id: site, org: 'acme', previewToken: 'secret-token' }]]);
  return (host) => routedPreviewSite(preview, sites, host);
}
const AUTHOR = asRole('acme', 'author');

describe('the author view on the preview host', { timeout: 600_000, skip: SKIP_STORE }, () => {
  let f;
  let server;
  let base;
  const handOvers = [];

  /** Core as the grant, with the plugin routed to the fake Google (the router's check, then the view). */
  const callerOf = (grant) => ({
    authors: {
      view: async (input) => viewDocument(f.runtime, await requireSiteAccess({ runtime: f.runtime, grant }, input.site, 'preview'), input, f.seams),
      viewMedia: async (input) => viewImage(f.runtime, await requireSiteAccess({ runtime: f.runtime, grant }, input.site, 'preview'), input, f.seams),
    },
  });

  before(async () => {
    f = await authorsViewSite({ latencyMs: 0 });
    const handler = createAuthorView({
      runtime: f.runtime,
      gate: {
        accountOf: (req) => (/(^|;\s*)foliwake_preview=author/.test(req.headers.cookie ?? '') ? 'acc_author' : null),
        handOver: (req, res) => {
          handOvers.push(req.url);
          res.writeHead(302, { Location: 'http://localhost/_foliwake/preview?to=x' }).end();
        },
      },
      grantOfKey: (key) => (key === KEY ? AUTHOR : null),
      grantOfAccount: (account) => (account === 'acc_author' ? AUTHOR : null),
      previewSite: routedSites(f.s.site),
      callerOf,
    });
    server = http.createServer((req, res) => void handler(req, res).catch((error) => res.writeHead(500).end(String(error))));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await f?.close();
  });

  /** A request with its own Host header (fetch does not send one), answered as { status, headers, body }. */
  const request = (pathname, { method = 'GET', headers = {}, host = `${f.s.site}.preview.test` } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(`${base}${pathname}`, { method, headers: { ...headers, host } }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  const get = (pathname, headers = {}, host = undefined) => request(pathname, { headers, ...(host ? { host } : {}) });
  const viewPath = () => `/_foliwake/view/${f.ids.gestures}`;

  test('a sign-in key sees the page, private and not indexed; its image is served from the view', async () => {
    const res = await get(viewPath(), { authorization: `Bearer ${KEY}` });
    const html = res.body.toString('utf8');
    assert.equal(res.status, 200, html);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.headers['cache-control'], 'private, no-store');
    assert.equal(res.headers['x-robots-tag'], 'noindex');
    assert.equal(res.headers['x-foliwake-view'], 'page');
    assert.match(html, /Everybody stops\./);
    assert.doesNotMatch(html, new RegExp(`${KEY}|secret-token|googleusercontent`));
    const src = /<img[^>]+src="([^"]+)"/.exec(html)?.[1];
    assert.match(src, new RegExp(`^/_foliwake/view/${f.ids.gestures}/media/`));
    const image = await get(src, { authorization: `Bearer ${KEY}` });
    assert.equal(image.status, 200);
    assert.equal(image.headers['content-type'], 'image/png');
    assert.equal(image.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual([...image.body], [...PNG]);
  });

  test('the hand-over cookie names the author; a browser without it is sent through the hand-over', async () => {
    const res = await get(viewPath(), { cookie: 'foliwake_preview=author', accept: 'text/html' });
    assert.equal(res.status, 200);
    const browser = await get(viewPath(), { accept: 'text/html' });
    assert.equal(browser.status, 302);
    assert.equal(handOvers.at(-1), viewPath());
    assert.equal((await get(viewPath())).status, 401, 'a script without credentials');
  });

  test('the shared preview password and a branch grant are refused; a bad key is 401', async () => {
    const basic = `Basic ${Buffer.from('preview:secret-token').toString('base64')}`;
    // A browser behind an outer gate sends the shared password on every request: it is handed over to sign in,
    // never let in on that password.
    const browser = await get(viewPath(), { authorization: basic, accept: 'text/html' });
    assert.equal(browser.status, 302);
    assert.equal(handOvers.at(-1), viewPath());
    assert.equal((await get(viewPath(), { authorization: basic })).status, 403, 'a script with the shared password');
    assert.equal((await get(viewPath(), { authorization: 'Bearer branch-grant' })).status, 403);
    assert.equal((await get(viewPath(), { authorization: 'Bearer fwk_wrong' })).status, 401);
  });

  test('unknown documents, other sites, branch hosts and malformed addresses are 404; only GET', async () => {
    const auth = { authorization: `Bearer ${KEY}` };
    assert.equal((await get('/_foliwake/view/unknownDocument0000', auth)).status, 404);
    assert.equal((await get('/_foliwake/view/short', auth)).status, 404);
    assert.equal((await get(viewPath(), auth, 'other.preview.test')).status, 404);
    assert.equal((await get(viewPath(), auth, `feature--${f.s.site}--acme.preview.test`)).status, 404);
    assert.equal((await get(viewPath(), auth, `feature.${f.s.site}.preview.test`)).status, 404);
    assert.equal((await get(`${viewPath()}/media/view%3Anope`, auth)).status, 404);
    const post = await request(viewPath(), { method: 'POST', headers: auth });
    assert.equal(post.status, 405);
  });
});
