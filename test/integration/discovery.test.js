// GET /.well-known/foliwake.json (docs/contracts/discovery.md): the site's public facts for an embedding
// app, on the live and preview listeners. Shape, headers, no secrets, live.url equal to the serving
// origin, preview behind its credentials, open on a live site whose access rules close every path,
// and the contract numbers equal to the engine's own constants.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { DISCOVERY_PATH, HOOK_EVENTS, HOOK_VERSION, PLAIN_MAJOR } from '@foliwake/release-formats/discovery';
import { PLAIN_VERSION, startOrigin, startSitesOrigin } from '@foliwake/origin/server';

import { deliveryBody } from '../../dist/cdn/app-hook.js';
import { HTML_CONTRACT } from '../../dist/publish/records.js';
import { servedSite } from '../../dist/server/origin-sites.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const TOKEN = 'preview-token-for-discovery-tests-0123456789';
const AUTH = { authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const FACTS = {
  liveUrl: 'https://www.example.org',
  previewUrl: 'https://my-site.preview.example.org',
  mediaCdn: 'https://media.example.org',
};

function request(port, pathname, { method = 'GET', host = `127.0.0.1:${port}`, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: pathname, method, headers: { host, ...headers } };
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(options) {
  const server = await startOrigin({ store: createMemoryStore(), site: 'my-site', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe('discovery document', () => {
  let live;
  let preview;
  let closed;

  before(async () => {
    live = await listen({ channel: 'live', liveUrl: FACTS.liveUrl, discovery: FACTS });
    preview = await listen({ channel: 'preview', authToken: TOKEN, discovery: FACTS });
    // With access control every page request pins a release and checks its rules first.
    const access = { verifyToken: async () => false };
    closed = await listen({ channel: 'live', liveUrl: FACTS.liveUrl, discovery: FACTS, access });
  });

  after(async () => {
    await live?.close();
    await preview?.close();
    await closed?.close();
  });

  test('live: the shape, on the configured live host', async () => {
    const res = await request(live.port, DISCOVERY_PATH, { host: 'www.example.org' });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text), {
      foliwake: { discovery: 1 },
      site: 'my-site',
      live: { url: 'https://www.example.org' },
      preview: { url: FACTS.previewUrl, auth: { type: 'basic', username: 'preview' } },
      media: { cdn: FACTS.mediaCdn },
      contracts: { plain: 2, html: HTML_CONTRACT, blocks: 2, hook: 1 },
      hooks: { events: ['delivery.settled', 'ping'], signature: 'v1' },
    });
  });

  test('live: headers, ETag and a 304', async () => {
    const res = await request(live.port, DISCOVERY_PATH, { host: 'www.example.org' });
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(res.headers['cache-control'], 'public, max-age=300');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['access-control-allow-origin'], '*');
    assert.match(res.headers['cache-tag'], /^fw:my-site:/);
    assert.match(res.headers.etag, /^"d1-[0-9a-f]{64}"$/);
    const again = await request(live.port, DISCOVERY_PATH, {
      host: 'www.example.org',
      headers: { 'if-none-match': res.headers.etag },
    });
    assert.equal(again.status, 304);
    assert.equal(again.text, '');
    assert.equal(again.headers.etag, res.headers.etag);
  });

  test('live: live.url is the origin it is served from', async () => {
    const other = JSON.parse((await request(live.port, DISCOVERY_PATH, { host: 'alias.example.org' })).text);
    assert.equal(other.live.url, 'https://alias.example.org', 'the configured scheme, this host');
    const local = await listen({ channel: 'live' });
    try {
      const doc = JSON.parse((await request(local.port, DISCOVERY_PATH)).text);
      assert.equal(doc.live.url, `http://127.0.0.1:${local.port}`, 'http on loopback without a live address');
      assert.equal(doc.preview, null, 'no preview address configured');
      assert.deepEqual(doc.media, { cdn: null });
    } finally {
      await local.close();
    }
  });

  test('no token, secret, hook address, engine version or organisation', async () => {
    const res = await request(preview.port, DISCOVERY_PATH, { headers: AUTH });
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes(TOKEN), 'the preview token is not named');
    for (const word of ['token', 'secret', 'password', 'version', 'org', 'generation', 'pages', 'providers']) {
      assert.ok(!new RegExp(`"${word}"`, 'i').test(res.text), `no "${word}" key`);
    }
  });

  test('preview: behind the preview credentials, no-store', async () => {
    assert.equal((await request(preview.port, DISCOVERY_PATH)).status, 401);
    const res = await request(preview.port, DISCOVERY_PATH, { headers: AUTH });
    assert.equal(res.status, 200);
    assert.match(res.headers['cache-control'], /no-store/);
    assert.equal(JSON.parse(res.text).live.url, FACTS.liveUrl, 'preview names the configured live address');
  });

  test('live: served before the release pin and access rules', async () => {
    // A page goes through the release pin (nothing published: 404); discovery reads no release.
    assert.equal((await request(closed.port, '/questions')).status, 404);
    assert.equal((await request(closed.port, DISCOVERY_PATH, { host: 'www.example.org' })).status, 200);
  });

  test('only GET and HEAD', async () => {
    assert.equal((await request(live.port, DISCOVERY_PATH, { method: 'POST' })).status, 405);
    const head = await request(live.port, DISCOVERY_PATH, { method: 'HEAD', host: 'www.example.org' });
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
  });
});

describe('discovery on a multi-site listener', () => {
  test('each live host answers for its own site; the server passes public addresses only', async () => {
    const site = {
      id: 'my-site',
      liveHosts: ['www.example.org'],
      previewBaseHost: 'my-site.preview.example.org',
      liveUrl: FACTS.liveUrl,
      previewUrl: FACTS.previewUrl,
      previewToken: TOKEN,
      defaultBranch: 'main',
      storageTarget: null,
      imageResize: { by: 'cdn', cdnBase: FACTS.mediaCdn },
    };
    const served = servedSite(site, createMemoryStore());
    assert.deepEqual(served.discovery, FACTS);
    const { previewToken, ...liveSite } = served;
    assert.equal(previewToken, TOKEN);
    const server = await startSitesOrigin({ channel: 'live', port: 0, sites: [liveSite], log() {} });
    try {
      const res = await request(server.address().port, DISCOVERY_PATH, { host: 'www.example.org' });
      assert.equal(res.status, 200);
      const doc = JSON.parse(res.text);
      assert.equal(doc.site, 'my-site');
      assert.equal(doc.live.url, FACTS.liveUrl);
      assert.equal(doc.media.cdn, FACTS.mediaCdn);
      assert.equal(res.headers['x-foliwake-site'], 'my-site');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('discovery contract numbers are the engine constants', () => {
  test('plain, HTML and hook versions', () => {
    assert.equal(PLAIN_VERSION, `plain/${PLAIN_MAJOR}`);
    const body = deliveryBody(
      { site: 's', urls: [], allHtml: true },
      { generation: 1, siteRelease: 'sr', codeRelease: 'cd', operation: 'op' },
      false,
      'now',
    );
    assert.equal(body.version, HOOK_VERSION);
    assert.ok(HOOK_EVENTS.includes(body.event));
  });
});
