// Regression: a configured site that names its own credential
// variables (`storage.accessKeyEnv` / `secretKeyEnv`) silently falls back to
// the global FOLIWAKE_S3_ACCESS_KEY / FOLIWAKE_S3_SECRET_KEY — or to the
// built-in local test credentials — when those variables are unset
// (src/sites/config.js siteRuntime `secret`). With an explicit
// site configuration, global legacy variables must not silently replace that
// site's values; per-site credentials are part of cross-site isolation.
//
// Expected: a ConfigError (or a clear refusal before any store access) naming
// the missing variable. Observed: the site gets the global/default keys.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { loadProjectConfig, selectSite } from '../../dist/sites/config.js';

async function configWithCredentialEnv() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-review-cred-fallback-'));
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({
    version: 1,
    sites: [{
      id: 'a',
      code: { root: './a', repository: null },
      sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './a/content' } }],
      storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-review-cred-fallback', accessKeyEnv: 'SITE_A_S3_KEY', secretKeyEnv: 'SITE_A_S3_SECRET' },
      stateDir: './state/a',
      liveHosts: ['a.localhost'],
      previewBaseHost: 'preview.a.localhost',
    }],
  }));
  return { dir, file };
}

test('unset per-site credential variables fall back to global credentials', async () => {
  const { dir, file } = await configWithCredentialEnv();
  try {
    const env = { FOLIWAKE_S3_ACCESS_KEY: 'GLOBAL-KEY-OF-ANOTHER-SITE', FOLIWAKE_S3_SECRET_KEY: 'GLOBAL-SECRET' };
    let site = null;
    try {
      site = (await loadProjectConfig({ file, env })).sites.get('a');
    } catch (error) {
      assert.match(error.message, /SITE_A_S3_KEY/, 'a refusal should name the missing variable');
      return;
    }
    assert.notEqual(site.store.accessKeyId, 'GLOBAL-KEY-OF-ANOTHER-SITE', 'site "a" silently uses the global access key');
    assert.notEqual(site.store.secretAccessKey, 'GLOBAL-SECRET', 'site "a" silently uses the global secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unset per-site credential variables fall back to the built-in local test keys', async () => {
  const { dir, file } = await configWithCredentialEnv();
  try {
    let site = null;
    try {
      site = (await loadProjectConfig({ file, env: {} })).sites.get('a');
    } catch (error) {
      assert.match(error.message, /SITE_A_S3_KEY/);
      return;
    }
    assert.notEqual(site.store.accessKeyId, 'foliwake-local-access', 'site "a" silently uses the built-in local test key');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('selecting a site with unset credential variables names them; set variables are used as given', async () => {
  const { dir, file } = await configWithCredentialEnv();
  try {
    const missing = await loadProjectConfig({ file, env: { FOLIWAKE_S3_ACCESS_KEY: 'GLOBAL', SITE_A_S3_KEY: 'k' } });
    assert.throws(() => selectSite(missing, 'a'), (error) => error.name === 'ConfigError' && /SITE_A_S3_SECRET/.test(error.message) && !/SITE_A_S3_KEY\b(?!_)/.test(error.message.replace('SITE_A_S3_SECRET', '')));
    const ok = await loadProjectConfig({ file, env: { SITE_A_S3_KEY: 'key-a', SITE_A_S3_SECRET: 'secret-a', FOLIWAKE_S3_ACCESS_KEY: 'GLOBAL' } });
    const site = selectSite(ok, 'a');
    assert.equal(site.store.accessKeyId, 'key-a');
    assert.equal(site.store.secretAccessKey, 'secret-a');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
