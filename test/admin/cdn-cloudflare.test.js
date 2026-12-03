// Delivery & cache: what the CDN view reports per site (src/admin/cdn.ts) and the read-only
// Cloudflare check (src/cdn/cloudflare-check.ts, src/admin/site-checks.ts). The Cloudflare API is a
// fake fetch: these tests never reach the network.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import '../isolate-ledger.js';
import { cdnView } from '../../dist/admin/cdn.js';
import { checkCloudflare, cloudflareSettingsOf } from '../../dist/cdn/cloudflare-check.js';
import { CLOUDFLARE_CHECK_COOLDOWN_MS, siteCheckRunner } from '../../dist/admin/site-checks.js';

const TOKEN = 'cf-token-value-never-shown-41d9';
const ZONE = '0123456789abcdef0123456789abcdef';

function stateOf(sites, top = {}) {
  const raw = { version: 1, ...top, sites };
  return {
    snapshot: { raw },
    entries: sites.map((s) => ({ id: s.id, raw: s })),
    cacheUrl: top.cache?.url ?? 'http://127.0.0.1:8090',
  };
}

describe('cdnView', () => {
  const env = { A_PURGE: 'x', CF_ZONE: ZONE, CF_TOKEN: TOKEN };

  test('a Cloudflare-only site: names and set/missing, plan, configured-not-verified; never a value', () => {
    const cache = { provider: 'cloudflare', zoneIdEnv: 'CF_ZONE', purgeTokenEnv: 'CF_MISSING', plan: 'pro' };
    const view = cdnView(stateOf([{ id: 'a', cache }]), env);
    const cloudflare = view.providers.find((p) => p.id === 'cloudflare');
    assert.equal(cloudflare.status, 'available');
    assert.equal(cloudflare.cloudflare.state, 'configured-not-verified');
    assert.deepEqual(cloudflare.cloudflare.sites.a, {
      state: 'configured-not-verified',
      zoneId: { env: 'CF_ZONE', status: 'set' },
      purgeToken: { env: 'CF_MISSING', status: 'missing' },
      plan: 'pro',
    });
    assert.deepEqual(view.sites.a, { caches: ['cloudflare'] });
    assert.equal(view.current, 'cloudflare');
    // Its purge token is Cloudflare's, not a Varnish token.
    assert.equal(view.providers.find((p) => p.id === 'local-varnish').inspection.purgeTokens.a, null);
    assert.ok(!JSON.stringify(view).includes(ZONE) && !JSON.stringify(view).includes(TOKEN));
  });

  test('cache.providers with both: a purger set, each with its own token name', () => {
    const providers = [
      { provider: 'varnish', purgeTokenEnv: 'A_PURGE' },
      { provider: 'cloudflare', zoneIdEnv: 'CF_ZONE', purgeTokenEnv: 'CF_TOKEN' },
    ];
    const top = { cache: { url: 'http://127.0.0.1:8090' } };
    const view = cdnView(stateOf([{ id: 'b', cache: { providers } }], top), env);
    assert.deepEqual(view.sites.b, { caches: ['local-varnish', 'cloudflare'] });
    assert.equal(view.current, 'local-varnish');
    const varnish = view.providers.find((p) => p.id === 'local-varnish').inspection;
    assert.equal(varnish.state, 'configured-not-verified');
    assert.deepEqual(varnish.purgeTokens.b, { env: 'A_PURGE', status: 'set' });
    assert.equal(view.providers.find((p) => p.id === 'cloudflare').cloudflare.sites.b.plan, null);
  });

  test('no Cloudflare: not-configured; Fastly and Akamai only as planned, never as providers', () => {
    const view = cdnView(stateOf([{ id: 'c', cache: { purgeTokenEnv: 'A_PURGE' } }, { id: 'd' }]), env);
    const cloudflare = view.providers.find((p) => p.id === 'cloudflare').cloudflare;
    assert.equal(cloudflare.state, 'not-configured');
    assert.deepEqual(cloudflare.sites.d, { state: 'not-configured' });
    assert.deepEqual(view.sites, { c: { caches: ['local-varnish'] }, d: { caches: [] } });
    assert.deepEqual(view.providers.map((p) => p.id), ['none', 'local-varnish', 'cloudflare']);
    assert.deepEqual(view.planned.map((p) => p.displayName), ['Fastly', 'Akamai']);
  });
});

/** A fake Cloudflare API: answers by path, records every request. */
function fakeApi(answers) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, auth: init.headers.Authorization });
    const path = new URL(url).pathname.replace('/client/v4', '');
    const answer = answers[path.startsWith('/zones/') ? 'zone' : 'verify'];
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'function') return answer(init);
    const [status, body, headers = {}] = answer;
    return new Response(JSON.stringify(body), { status, headers });
  };
  return { fetch, calls };
}

const settings = (over = {}) => ({
  zoneId: ZONE,
  zoneIdEnv: 'CF_ZONE',
  token: TOKEN,
  tokenEnv: 'CF_TOKEN',
  plan: 'pro',
  ...over,
});
const ACTIVE = [200, { success: true, errors: [], result: { id: 'tok', status: 'active' } }];
const zoneOk = (extra = {}) => {
  const plan = { name: 'Pro Website', legacy_id: 'pro' };
  const result = { id: ZONE, name: 'example.com', status: 'active', plan, ...extra };
  return [200, { success: true, errors: [], result }];
};
/** A Cloudflare error answer with these codes. */
const failed = (status, ...codes) => [status, { success: false, errors: codes.map((code) => ({ code })) }];
/** Runs the check against a fake API answering `answers`. */
const checkWith = (answers, over) => checkCloudflare(settings(over), { fetch: fakeApi(answers).fetch });
const itemNamed = (report, name) => report.items.find((i) => i.name === name);
const names = (report) => report.items.map((i) => `${i.name}:${i.ok}`);
const noSecret = (report) => {
  const text = JSON.stringify(report);
  assert.ok(!text.includes(TOKEN), 'no token');
  assert.ok(!text.includes(ZONE), 'no zone id');
};

describe('checkCloudflare (fake API)', () => {
  test('token active and zone reachable: two GETs with the bearer token, never a purge', async () => {
    const api = fakeApi({ verify: ACTIVE, zone: zoneOk() });
    const report = await checkCloudflare(settings(), { fetch: api.fetch });
    assert.equal(report.ok, true);
    assert.deepEqual(names(report), ['Variables:true', 'Token:true', 'Zone:true', 'Plan:true']);
    assert.equal(report.zoneName, 'example.com');
    assert.match(report.message, /does not show whether the token may purge.*Nothing was purged/);
    const requests = api.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    assert.deepEqual(requests, ['GET /client/v4/user/tokens/verify', `GET /client/v4/zones/${ZONE}`]);
    assert.ok(api.calls.every((c) => c.auth === `Bearer ${TOKEN}` && !c.url.includes('purge')));
    noSecret(report);
  });

  test('purge permission is reported when Cloudflare lists permissions', async () => {
    const yes = await checkWith({ verify: ACTIVE, zone: zoneOk({ permissions: ['#zone:read', '#cache_purge:edit'] }) });
    assert.deepEqual(names(yes).at(-1), 'Purge permission:true');
    assert.doesNotMatch(yes.message, /does not show/);
    const no = await checkWith({ verify: ACTIVE, zone: zoneOk({ permissions: ['#zone:read'] }) });
    assert.equal(no.ok, false);
    assert.match(no.items.at(-1).message, /does not list cache purge/);
  });

  test('missing variables: Cloudflare is not contacted', async () => {
    const api = fakeApi({});
    const report = await checkCloudflare(settings({ token: null }), { fetch: api.fetch });
    assert.equal(report.ok, false);
    assert.equal(api.calls.length, 0);
    assert.match(report.items[0].message, /^CF_TOKEN is not set on this server/);
  });

  test('a bad token, in plain language with Cloudflare codes only', async () => {
    const refused = [401, { success: false, errors: [{ code: 1000, message: `Invalid API Token ${TOKEN}` }] }];
    const zoneRefused = [401, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] }];
    const report = await checkWith({ verify: refused, zone: zoneRefused });
    assert.equal(report.ok, false);
    assert.match(
      itemNamed(report, 'Token').message,
      /does not accept the token in CF_TOKEN: it is invalid, revoked or mistyped \(HTTP 401, Cloudflare code 1000\)/,
    );
    noSecret(report);
  });

  test('an account-owned token: verify refuses it, the zone accepts it', async () => {
    const report = await checkWith({ verify: failed(401, 1000), zone: zoneOk() });
    assert.equal(report.ok, true);
    assert.match(itemNamed(report, 'Token').message, /not a user token/);
  });

  test('zone not found and no permission', async () => {
    const missing = await checkWith({ verify: ACTIVE, zone: failed(404, 1001) });
    assert.match(itemNamed(missing, 'Zone').message, /no zone with the id in CF_ZONE/);
    const denied = await checkWith({ verify: ACTIVE, zone: failed(403, 9109) });
    assert.match(itemNamed(denied, 'Zone').message, /no permission to read this zone/);
    for (const r of [missing, denied]) {
      assert.equal(r.ok, false);
      noSecret(r);
    }
  });

  test('plan: a configured plan above the zone’s fails, a lower or absent one is safe', async () => {
    const above = await checkWith({ verify: ACTIVE, zone: zoneOk() }, { plan: 'enterprise' });
    assert.equal(above.items.at(-1).ok, false);
    assert.match(above.items.at(-1).message, /Set "plan": "pro"/);
    const absent = await checkWith({ verify: ACTIVE, zone: zoneOk() }, { plan: undefined });
    assert.equal(absent.ok, true);
    assert.match(absent.items.at(-1).message, /free plan's lower limit \(no "plan" set\)/);
  });

  test('rate limited: the zone is not read, the wait is reported', async () => {
    const api = fakeApi({ verify: [429, { success: false, errors: [{ code: 10013 }] }, { 'retry-after': '30' }] });
    const report = await checkCloudflare(settings(), { fetch: api.fetch });
    assert.equal(api.calls.length, 1);
    assert.match(report.items.at(-1).message, /try again in 30 s/);
  });

  test('network error and timeout', async () => {
    const down = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const offline = await checkWith({ verify: down });
    assert.match(offline.items.at(-1).message, /could not be reached from this server \(network error ENOTFOUND\)/);
    const hang = (init) =>
      new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    // AbortSignal.timeout does not keep the process alive; a server does.
    const alive = setInterval(() => {}, 1000);
    const fetch = fakeApi({ verify: hang }).fetch;
    const slow = await checkCloudflare(settings(), { fetch, timeoutMs: 50 }).finally(() => clearInterval(alive));
    assert.equal(slow.ok, false);
    assert.match(slow.items.at(-1).message, /did not answer within/);
  });

  test('cloudflareSettingsOf: alone, in a purger set, or none', () => {
    const base = { url: 'http://127.0.0.1:8090', port: 8090, tokenFile: '/x', token: TOKEN, tokenEnv: 'CF_TOKEN' };
    const alone = { ...base, provider: 'cloudflare', zoneIdEnv: 'CF_ZONE', zoneId: ZONE, plan: 'pro' };
    assert.deepEqual(cloudflareSettingsOf(alone), settings());
    const several = { varnish: true, cloudflare: settings({ plan: undefined }) };
    assert.equal(cloudflareSettingsOf({ ...base, several }), several.cloudflare);
    assert.equal(cloudflareSettingsOf(base), null);
  });
});

describe('siteCheckRunner cdn-cloudflare', () => {
  const baseCache = { url: 'http://127.0.0.1:8090', port: 8090, tokenFile: '/x', token: TOKEN, tokenEnv: 'CF_TOKEN' };
  const site = (cache) => ({ id: 's', cache: { ...baseCache, ...cache } });
  const runnerFor = (cache, api, clock = { t: 0 }) =>
    siteCheckRunner({
      configFile: '/x',
      checkTimeoutMs: 2000,
      fetch: api.fetch,
      now: () => clock.t,
      resolvedSite: async () => ({ state: { snapshot: { revision: 'sha256:r1' } }, site: site(cache) }),
    });

  test('labels the result with the revision; reuses it within the cooldown, asks again after', async () => {
    const api = fakeApi({ verify: ACTIVE, zone: zoneOk() });
    const clock = { t: 0 };
    const run = runnerFor({ provider: 'cloudflare', zoneIdEnv: 'CF_ZONE', zoneId: ZONE, plan: 'pro' }, api, clock);
    const first = await run('s', 'cdn-cloudflare');
    assert.equal(first.ok, true);
    assert.equal(first.revision, 'sha256:r1');
    assert.equal(first.target, 'cloudflare zone example.com');
    assert.equal(await run('s', 'cdn-cloudflare'), first);
    assert.equal(api.calls.length, 2);
    clock.t = CLOUDFLARE_CHECK_COOLDOWN_MS;
    await run('s', 'cdn-cloudflare');
    assert.equal(api.calls.length, 4);
  });

  test('a site without Cloudflare: 422, nothing contacted', async () => {
    const api = fakeApi({});
    const notConfigured = (e) => e.status === 422 && e.code === 'CDN_NOT_CONFIGURED';
    await assert.rejects(runnerFor({}, api)('s', 'cdn-cloudflare'), notConfigured);
    assert.equal(api.calls.length, 0);
  });
});
