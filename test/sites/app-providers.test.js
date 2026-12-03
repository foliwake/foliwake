// `{provider: "app"}` in `cache.providers` (contract §8.7): what is accepted, the members it gives, and
// the URL rules (https only, no private addresses unless the operator allows them).
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { cachePurger, needsRefreshRunner, purgesCloudflare } from '../../dist/cdn/purger.js';
import { loadProjectConfig, selectSite } from '../../dist/sites/config.js';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const ENV = { ACCESS: 'a', SECRET: 's', VARNISH_TOKEN: 'a-long-enough-purge-token-123456' };
const VARNISH = { provider: 'varnish', purgeTokenEnv: 'VARNISH_TOKEN' };
const APP = {
  provider: 'app',
  id: 'shop-app',
  url: 'https://shop.example/api/webhooks/foliwake',
  secretEnv: 'ONE__APP_HOOK_SECRET',
};

async function projectWith(cache, env = ENV) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-app-providers-'));
  dirs.push(dir);
  const site = {
    id: 'one',
    code: { root: '../code', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../content' } }],
    storage: {
      endpoint: 'http://127.0.0.1:8333',
      bucket: 'foliwake-one',
      accessKeyEnv: 'ACCESS',
      secretKeyEnv: 'SECRET',
    },
    stateDir: './state',
    liveHosts: ['one.localhost'],
    previewBaseHost: 'preview.one.localhost',
    cache,
  };
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({ version: 1, sites: [site], cache: { url: 'http://127.0.0.1:8090' } }));
  return selectSite(await loadProjectConfig({ file, env }), 'one');
}

test('Varnish and an app: caches first, the app last, named by id, never by URL or secret', async () => {
  const site = await projectWith({ providers: [APP, VARNISH] });
  const purger = await cachePurger(site);
  assert.deepEqual(
    purger.members.map((member) => member.kind),
    ['varnish', 'app'],
  );
  const app = purger.members[1];
  assert.equal(app.target, 'app shop-app');
  assert.equal(app.after, 'caches');
  assert.doesNotMatch(purger.target, /shop\.example|SECRET/);
  assert.equal(purgesCloudflare(site), false);
  assert.equal(needsRefreshRunner(site), true, 'the admin keeps a site with an app hook running');
});

test('the secret is resolved when the hook is sent; unset, the hook fails and says how to set it', async () => {
  const site = await projectWith({ providers: [APP] });
  const credentials = { resolve: async () => null };
  const app = await cachePurger(site, { credentials });
  const release = {
    generation: 2,
    siteRelease: null,
    codeRelease: null,
    operation: { id: 'op_1', kind: 'content_publish' },
  };
  const request = { site: 'one', urls: ['/a'], allHtml: false, phase: 'final', release };
  await assert.rejects(app.purge(request), /credential set ONE__APP_HOOK_SECRET/);
});

test('several apps need ids of their own; a default id is the URL host', async () => {
  const one = await projectWith({ providers: [{ ...APP, id: undefined }] });
  assert.equal((await cachePurger(one)).target, 'app shop.example');
  const second = { ...APP, id: 'other', url: 'https://other.example/hook' };
  const two = await cachePurger(await projectWith({ providers: [VARNISH, APP, second] }));
  assert.deepEqual(
    two.members.map((member) => member.target),
    ['varnish http://127.0.0.1:8090', 'app shop-app', 'app other'],
  );
});

test('an app entry that cannot be used is refused, by name', async () => {
  const refused = [
    [{ ...APP, url: 'http://shop.example/hook' }, /must use https:/],
    [{ ...APP, url: 'https://10.0.0.5/hook' }, /private address 10\.0\.0\.5/],
    [{ ...APP, url: 'https://[fd00::1]/hook' }, /private address fd00::1/],
    [{ ...APP, url: 'https://user:pw@shop.example/hook' }, /user name or password/],
    [{ ...APP, url: 'not a url' }, /absolute URL/],
    [{ ...APP, secretEnv: 'lower' }, /needs "secretEnv"/],
    [{ ...APP, token: 'x' }, /unknown key "cache.providers\[\].token"/],
  ];
  for (const [entry, message] of refused)
    await assert.rejects(projectWith({ providers: [entry] }), message, JSON.stringify(entry));
  const unnamed = [
    { ...APP, id: undefined },
    { ...APP, id: undefined, url: 'https://b.example/h' },
  ];
  await assert.rejects(projectWith({ providers: unnamed }), /each needs its own "id"/);
  await assert.rejects(projectWith({ providers: [APP, APP] }), /lists the app "shop-app" twice/);
});

test('http: to localhost only with the operator flag (local development)', async (t) => {
  const local = { ...APP, url: 'http://localhost:3000/api/webhooks/foliwake' };
  await assert.rejects(projectWith({ providers: [local] }), /FOLIWAKE_HOOKS_ALLOW_PRIVATE=1/);
  process.env.FOLIWAKE_HOOKS_ALLOW_PRIVATE = '1';
  t.after(() => delete process.env.FOLIWAKE_HOOKS_ALLOW_PRIVATE);
  const site = await projectWith({ providers: [local] });
  assert.equal((await cachePurger(site)).kind, 'app');
});
