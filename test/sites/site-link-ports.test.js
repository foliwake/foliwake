// The ports of a site's links (#26): `foliwake serve` names its listener ports; `foliwake server` serves live
// and preview on its one public port (FOLIWAKE_PUBLIC_SITE_PORT), which every derived link names instead.
// A site with an explicit liveUrl / previewUrl keeps it whatever the mode.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel } from '@foliwake/release-formats/branches';

import { branchPreviewUrl, siteBranchUrl } from '../../dist/sites/branch-urls.js';
import { ConfigError, loadProjectConfig } from '../../dist/sites/config.js';
import { siteLinks } from '../../dist/sites/urls.js';

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-link-ports-'));
});
after(() => rm(dir, { recursive: true, force: true }));

const LOCAL_ADDRESSES = { liveDomain: 'live.localhost', previewDomain: 'preview.localhost', scheme: 'http' };

const site = (id, overrides = {}) => ({
  id,
  code: { root: `../${id}-frontend`, repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `../${id}-content` } }],
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-${id}` },
  stateDir: `./.foliwake/${id}`,
  ...overrides,
});

async function load(config, env = {}) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(file, JSON.stringify({ version: 1, ...config }));
  return loadProjectConfig({ file, env });
}

async function demoSite(env, overrides = {}) {
  const project = await load({ addresses: LOCAL_ADDRESSES, sites: [site('demo', overrides)] }, env);
  return project.sites.get('demo');
}

describe('one-port server: links on the public port', () => {
  const env = { FOLIWAKE_PUBLIC_SITE_PORT: '18560' };

  test('preview and live links name the public port, not the listeners', async () => {
    const links = siteLinks(await demoSite(env));
    assert.equal(links.live.base, 'http://demo--default.live.localhost:18560');
    assert.equal(links.preview.base, 'http://demo.preview.localhost:18560');
    assert.equal(links.live.origin, 'derived');
  });

  test('branch preview links name the public port too', async () => {
    const demo = await demoSite(env);
    assert.equal(branchPreviewUrl(demo, 'feature'), 'http://feature.demo.preview.localhost:18560/');
    const url = new URL(siteBranchUrl(demo, branchLabel('feature'), null) ?? 'http://none');
    assert.match(url.hostname, /^feature-[0-9a-f]+--demo--default\.preview\.localhost$/);
    assert.equal(url.port, '18560');
  });

  test('the public port wins over listener ports written in the file', async () => {
    const project = await load(
      { addresses: LOCAL_ADDRESSES, listeners: { livePort: 9100, previewPort: 9101 }, sites: [site('demo')] },
      env,
    );
    assert.equal(siteLinks(project.sites.get('demo')).live.base, 'http://demo--default.live.localhost:18560');
    assert.equal(project.livePort, 9100, 'the listener settings themselves are unchanged');
  });

  test('an explicit liveUrl / previewUrl is kept as it is', async () => {
    const custom = { liveUrl: 'https://www.example.com', previewUrl: 'https://preview.example.com' };
    const links = siteLinks(await demoSite(env, custom));
    assert.equal(links.live.base, 'https://www.example.com');
    assert.equal(links.preview.base, 'https://preview.example.com');
    assert.equal(links.live.origin, 'explicit');
  });

  test('an invalid port is a configuration problem, never a link to a wrong port', async () => {
    for (const value of ['0', '65536', 'abc', '80.5']) {
      await assert.rejects(demoSite({ FOLIWAKE_PUBLIC_SITE_PORT: value }), (error) => {
        assert.ok(error instanceof ConfigError, String(error));
        assert.match(error.problems.join('\n'), /FOLIWAKE_PUBLIC_SITE_PORT must be a port number/);
        return true;
      });
    }
  });
});

describe('listeners (foliwake serve, dev): links as before', () => {
  test('without a public site port: the listener ports', async () => {
    const links = siteLinks(await demoSite({}));
    assert.equal(links.live.base, 'http://demo--default.live.localhost:8080');
    assert.equal(links.preview.base, 'http://demo.preview.localhost:8081');
  });

  test('listener ports from the file or the environment', async () => {
    const project = await load({
      addresses: LOCAL_ADDRESSES,
      listeners: { livePort: 9100, previewPort: 9101 },
      sites: [site('demo')],
    });
    assert.equal(siteLinks(project.sites.get('demo')).preview.base, 'http://demo.preview.localhost:9101');
    const fromEnv = await demoSite({ FOLIWAKE_ORIGIN_PORT: '9200', FOLIWAKE_PREVIEW_PORT: '9201' });
    assert.equal(siteLinks(fromEnv).live.base, 'http://demo--default.live.localhost:9200');
    assert.equal(branchPreviewUrl(fromEnv, 'feature'), 'http://feature.demo.preview.localhost:9201/');
  });

  test('an empty value counts as unset (as Compose passes an unset variable)', async () => {
    const links = siteLinks(await demoSite({ FOLIWAKE_PUBLIC_SITE_PORT: '' }));
    assert.equal(links.live.base, 'http://demo--default.live.localhost:8080');
  });
});
