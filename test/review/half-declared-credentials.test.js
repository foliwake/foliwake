// Regression of site-credential-fallback.test.js: a site that declares only ONE of
// accessKeyEnv / secretKeyEnv gets the other half from the global
// FOLIWAKE_S3_* variable (or the built-in local test value) without any
// diagnostic: its own access key is paired with another site's secret.
// Expected: a ConfigError ("declare both or neither"). Observed: accepted.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { loadProjectConfig, selectSite } from '../../dist/sites/config.js';

test('a site declaring only accessKeyEnv does not silently take the global secret', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-rereview-half-creds-'));
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({
    version: 1,
    sites: [{
      id: 'a', code: { root: './a', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './a/content' } }],
      storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-rereview-half-creds', accessKeyEnv: 'SITE_A_S3_KEY' },
      stateDir: './state/a', liveHosts: ['a.localhost'], previewBaseHost: 'preview.a.localhost',
    }],
  }));
  try {
    let site = null;
    try {
      site = selectSite(await loadProjectConfig({ file, env: { SITE_A_S3_KEY: 'key-a', FOLIWAKE_S3_SECRET_KEY: 'GLOBAL-SECRET-OF-ANOTHER-SITE' } }), 'a');
    } catch (error) {
      assert.match(error.message, /secretKeyEnv/);
      return;
    }
    assert.notEqual(site.store.secretAccessKey, 'GLOBAL-SECRET-OF-ANOTHER-SITE', 'site a pairs its own key with the global secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
