// `cache.providers` in a project configuration: what is accepted, and the purger it gives.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { cachePurger, purgesCloudflare } from '../../dist/cdn/purger.js';
import { loadProjectConfig, selectSite } from '../../dist/sites/config.js';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const ENV = { ACCESS: 'a', SECRET: 's', VARNISH_TOKEN: 'a-long-enough-purge-token-123456', ZONE: 'zone-id', CF_TOKEN: 'cf-purge-token' };

async function projectWith(cache, env = ENV) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-cache-providers-'));
  dirs.push(dir);
  const site = {
    id: 'one',
    code: { root: '../code', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../content' } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-one', accessKeyEnv: 'ACCESS', secretKeyEnv: 'SECRET' },
    stateDir: './state',
    liveHosts: ['one.localhost'],
    previewBaseHost: 'preview.one.localhost',
    ...(cache ? { cache } : {}),
  };
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({ version: 1, sites: [site], cache: { url: 'http://127.0.0.1:8090' } }));
  return selectSite(await loadProjectConfig({ file, env }), 'one');
}

const BOTH = [
  { provider: 'varnish', purgeTokenEnv: 'VARNISH_TOKEN' },
  { provider: 'cloudflare', zoneIdEnv: 'ZONE', purgeTokenEnv: 'CF_TOKEN', plan: 'pro' },
];

test('both providers give a set, one member for each, Varnish with its two phases', async () => {
  const site = await projectWith({ providers: BOTH });
  const purger = await cachePurger(site);
  assert.deepEqual(purger.members.map((member) => member.kind), ['varnish', 'cloudflare']);
  assert.equal(purger.members[0].singlePurge, undefined);
  assert.equal(purger.members[1].singlePurge, true);
  assert.equal(purger.target, 'varnish http://127.0.0.1:8090 + cloudflare zone zone-id');
  assert.doesNotMatch(purger.target, /token/i);
  assert.equal(purgesCloudflare(site), true);
  assert.equal(site.cache.token, ENV.VARNISH_TOKEN, 'the VCL setup reads Varnish\'s token where it always has');
});

test('one provider listed is that purger, not a set', async () => {
  const site = await projectWith({ providers: [BOTH[1]] });
  const purger = await cachePurger(site);
  assert.equal(purger.kind, 'cloudflare');
  assert.equal(purger.members, undefined);
});

test('a listed provider whose settings are missing fails its purges, and is never "no cache"', async () => {
  const site = await projectWith({ providers: BOTH }, { ACCESS: 'a', SECRET: 's' });
  const purger = await cachePurger(site);
  assert.equal(purger.members.length, 2);
  const request = { site: 'one', urls: [], allHtml: false, phase: 'final' };
  await assert.rejects(purger.members[0].purge(request), /VARNISH_TOKEN/);
  await assert.rejects(purger.members[1].purge(request), /ZONE and CF_TOKEN must be set/);

  const noToken = await projectWith({ providers: [{ provider: 'varnish' }, BOTH[1]] });
  const members = (await cachePurger(noToken)).members;
  await assert.rejects(members[0].purge(request), /Varnish purge token is not available/);
});

test('without providers: exactly what it was', async () => {
  const varnish = await projectWith({ purgeTokenEnv: 'VARNISH_TOKEN' });
  assert.equal((await cachePurger(varnish)).kind, 'varnish');
  assert.equal(purgesCloudflare(varnish), false);
  const cloudflare = await projectWith({ provider: 'cloudflare', zoneIdEnv: 'ZONE', purgeTokenEnv: 'CF_TOKEN' });
  assert.equal((await cachePurger(cloudflare)).kind, 'cloudflare');
  assert.equal(purgesCloudflare(cloudflare), true);
  assert.equal(await cachePurger(await projectWith(null)), null);
});

test('a site delivered by a Worker has a largest file it can deliver: the default, or what it states', async () => {
  const worker = BOTH[1];
  const stated = { ...worker, maxAssetBytes: 500_000_000 };
  const cases = [
    [undefined, undefined],
    [{ purgeTokenEnv: 'VARNISH_TOKEN' }, undefined],
    [{ providers: [BOTH[0]] }, undefined],
    [worker, { maxBytes: 100 * 1024 * 1024, isStated: false }],
    [stated, { maxBytes: 500_000_000, isStated: true }],
    [{ providers: [BOTH[0], stated] }, { maxBytes: 500_000_000, isStated: true }],
  ];
  for (const [cache, expected] of cases) {
    assert.deepEqual((await projectWith(cache)).deliveryCeiling, expected, JSON.stringify(cache));
  }
});

test('a configuration that cannot mean anything is refused, by name', async () => {
  const refused = [
    [{ providers: [] }, /non-empty list/],
    [{ providers: 'varnish' }, /non-empty list/],
    [{ providers: [{ provider: 'fastly' }] }, /must name "provider"/],
    [{ providers: [{ provider: 'varnish' }, { provider: 'varnish' }] }, /lists varnish twice/],
    [{ providers: [{ provider: 'cloudflare', zoneIdEnv: 'ZONE' }] }, /needs "zoneIdEnv" and "purgeTokenEnv"/],
    [{ providers: [{ ...BOTH[1], plan: 'gold' }] }, /"plan" must be one of/],
    [{ ...BOTH[1], maxAssetBytes: 0 }, /"maxAssetBytes" must be a whole number of bytes over 0/],
    [{ providers: [{ ...BOTH[1], maxAssetBytes: '9' }] }, /"maxAssetBytes" must be a whole number of bytes over 0/],
    [{ providers: [{ ...BOTH[0], maxAssetBytes: 9 }] }, /"maxAssetBytes" belongs to a "cloudflare" provider/],
    [{ maxAssetBytes: 9 }, /"maxAssetBytes" belongs to a "cloudflare" provider/],
    [{ providers: BOTH, purgeTokenEnv: 'VARNISH_TOKEN' }, /replaces "cache.purgeTokenEnv"/],
    [{ provider: 'cloudflare', zoneIdEnv: 'ZONE', purgeTokenEnv: 'CF_TOKEN', plan: 'gold' }, /"cache.plan" must be one of/],
  ];
  for (const [cache, message] of refused) await assert.rejects(projectWith(cache), message, JSON.stringify(cache));
});
