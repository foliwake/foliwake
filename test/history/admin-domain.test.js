// History URLs follow the EFFECTIVE history domain (review round 2, finding
// 4): the configured addresses.historyDomain, or an explicit --history-domain
// override of it, with or without address defaults. When no usable URL can be
// built, opening fails with an actionable error and no grant URL is returned.
// Injected fake S3 responses (no network), loopback history listener.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startAdminHistory } from '../../dist/history/admin.js';

const RELEASE = `sr_${'a'.repeat(32)}`;
const HEX = RELEASE.slice(3);

function site({ id = 'ultra', historyUrlPattern = null } = {}) {
  const ref = { site_release: RELEASE, generation: 1, committed_at: '2026-10-24T00:00:00Z' };
  const record = { site: id, parent: null, content_release: 'cr_a', code_release: 'cd_a', created_at: ref.committed_at, operation: { kind: 'init', id: 'op_a', pages: [] } };
  return {
    id,
    missingCredentials: [],
    storageTarget: 'isolated',
    dbPath: null,
    liveHosts: [`${id}.live.example`],
    liveUrl: `https://${id}.live.example`,
    previewBaseHost: `${id}.preview.example`,
    previewUrl: `https://${id}.preview.example`,
    addresses: { historyUrlPattern },
    store: {
      endpoint: 'http://127.0.0.1:9',
      bucket: 'isolated',
      accessKeyId: 'fake-test-key',
      secretAccessKey: 'fake-test-secret',
      fetch: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        return new Response(JSON.stringify(url.pathname.endsWith('/refs/live.json') ? ref : record), { status: 200, headers: { etag: '"t"', 'content-type': 'application/json' } });
      },
    },
  };
}

async function open({ current, domain, scheme = null, publicPort = null }) {
  const history = await startAdminHistory({
    site: async () => current,
    adminAlive: () => true,
    domain,
    scheme,
    port: 0,
    publicPort,
    adminOrigin: 'http://127.0.0.1:8099',
    log: () => {},
  });
  try {
    const [status, result] = await history.api({ method: 'POST', rest: `/history/${RELEASE}/open`, siteId: current.id, adminSession: 's', query: new URLSearchParams(), body: {} });
    return { status, result, port: history.port };
  } catch (error) {
    return { error };
  } finally {
    await history.close();
  }
}

const base = (url) => url.split('?')[0];

test('configured domain: the address resolver URL (scheme from addresses)', async () => {
  const { status, result } = await open({ current: site({ historyUrlPattern: 'https://r-<release>--ultra.history.example' }), domain: 'history.example' });
  assert.equal(status, 200);
  assert.equal(base(result.url), `https://r-${HEX}--ultra.history.example/_foliwake-history/enter`);
  assert.match(result.url, /\?grant=[A-Za-z0-9_-]{43}$/);
  const http = await open({ current: site({ historyUrlPattern: 'http://r-<release>--ultra.history.example' }), domain: 'history.example', scheme: 'http' });
  assert.equal(base(http.result.url), `http://r-${HEX}--ultra.history.example/_foliwake-history/enter`);
});

test('override of an existing configured domain: the override wins', async () => {
  const { status, result } = await open({ current: site({ historyUrlPattern: 'https://r-<release>--ultra.history.example' }), domain: 'other.example' });
  assert.equal(status, 200);
  assert.equal(base(result.url), `https://r-${HEX}--ultra.other.example/_foliwake-history/enter`);
});

test('override without any address defaults: a usable URL on the override domain', async () => {
  const { status, result } = await open({ current: site({ historyUrlPattern: null }), domain: 'history.example' });
  assert.equal(status, 200);
  assert.equal(base(result.url), `https://r-${HEX}--ultra.history.example/_foliwake-history/enter`);
});

test('local default domain: the listener itself', async () => {
  const { status, result, port } = await open({ current: site(), domain: null });
  assert.equal(status, 200);
  assert.equal(base(result.url), `http://r-${HEX}--ultra.history.localhost:${port}/_foliwake-history/enter`);
});

test('no usable URL: actionable error, no grant URL', async () => {
  const { error, result } = await open({ current: site({ id: 'a-very-long-site-id' }), domain: 'history.example' });
  assert.equal(result, undefined);
  assert.equal(error.status, 422);
  assert.match(error.message, /history hosts|history address/);
});

test('a resolver that cannot build a URL for the effective domain: no grant is minted', async () => {
  const { HistoryService } = await import('../../dist/history/origin.js');
  const current = site();
  const store = { get: async (key) => ({ status: 'ok', token: 't', contentType: null, body: Buffer.from(JSON.stringify(key === 'refs/live.json' ? { site_release: RELEASE, generation: 1, committed_at: '2026-10-24T00:00:00Z' } : { site: 'ultra', parent: null, content_release: 'cr_a', code_release: 'cd_a', created_at: '2026-10-24T00:00:00Z', operation: { kind: 'init', id: 'op_a', pages: [] } })) }) };
  for (const publicUrl of [() => null, () => 'null', () => `https://r-${HEX}--ultra.wrong.example/`]) {
    const service = new HistoryService({ sites: [{ id: current.id, store, liveHosts: current.liveHosts }], domain: 'history.example', publicUrl, adminAlive: () => true, log: () => {} });
    const issued = [];
    const issue = service.access.issue.bind(service.access);
    service.access.issue = (input) => {
      issued.push(input);
      return issue(input);
    };
    await assert.rejects(service.open({ site: 'ultra', release: RELEASE, adminSession: 's' }), (error) => error.status === 422 && error.kind === 'no-history-url' && /addresses\.historyDomain|--history-domain/.test(error.message));
    assert.equal(issued.length, 0, 'no grant minted');
  }
});

test('a public port (`foliwake server`): links name it, the listener keeps its own', async () => {
  const local = await open({ current: site(), domain: null, publicPort: 8080 });
  assert.equal(base(local.result.url), `http://r-${HEX}--ultra.history.localhost:8080/_foliwake-history/enter`);
  assert.notEqual(local.port, 8080);
  const hosted = await open({ current: site(), domain: 'history.example', scheme: 'http', publicPort: 8090 });
  assert.equal(base(hosted.result.url), `http://r-${HEX}--ultra.history.example:8090/_foliwake-history/enter`);
  const standard = await open({ current: site(), domain: 'history.example', publicPort: 443 });
  assert.equal(base(standard.result.url), `https://r-${HEX}--ultra.history.example/_foliwake-history/enter`);
});

test('the history domain: the override, else addresses.historyDomain, else the fallback', async () => {
  const { startHistoryListener } = await import('../../dist/admin/history-start.js');
  const projectWith = (addresses) => async () => ({ entries: [], addresses });
  const domainOf = async (options, addresses) => {
    const input = { options: { port: 0, ...options }, project: projectWith(addresses), adminAlive: async () => true };
    const history = await startHistoryListener({ ...input, adminOrigin: 'http://localhost:8080' });
    await history.close();
    return history.domain;
  };
  const configured = { historyDomain: 'past.example' };
  assert.equal(await domainOf({ domain: 'set.example', fallbackDomain: 'history.example' }, configured), 'set.example');
  assert.equal(await domainOf({ fallbackDomain: 'history.example' }, configured), 'past.example');
  assert.equal(await domainOf({ fallbackDomain: 'history.example' }, null), 'history.example');
  assert.equal(await domainOf({}, null), 'history.localhost');
});
