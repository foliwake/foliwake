// The `provisioning` template of sites.create (src/sites/provisioning.ts) and its place in the loader.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConfigError, parseProjectConfig } from '../../dist/sites/config.js';
import { provisioningProblems, siteEntryOf } from '../../dist/sites/provisioning.js';

const template = { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: 'https://s3.example', bucket: 'foliwake-{org}-{site}', accessKeyEnv: 'KEY_ID', secretKeyEnv: 'KEY_SECRET', createBucket: true } };
const addresses = { liveDomain: 'live.example', previewDomain: 'preview.example' };

test('a valid template has no problems; each wrong field is named', () => {
  assert.deepEqual(provisioningProblems(template, true), []);
  assert.deepEqual(provisioningProblems(undefined, false), []);
  assert.match(provisioningProblems(template, false).join('\n'), /needs installation "addresses"/);
  const wrong = provisioningProblems({ ...template, extra: 1, storage: { ...template.storage, bucket: 'fixed-name', accessKeyEnv: 'lower', createBucket: 'yes', endpoint: 'ftp://x' } }, true).join('\n');
  for (const part of ['unknown key "provisioning.extra"', 'bucket name pattern with {site}', 'accessKeyEnv must be an environment variable name', 'createBucket must be true or false', 'http(s) URL']) assert.ok(wrong.includes(part), part);
});

test('the entry of a created site: paths relative to the file, the bucket from the pattern, the pages pushed from the project as its source', () => {
  const entry = siteEntryOf({ ...template, storage: { ...template.storage, region: 'auto' }, previewTokenEnv: 'PREVIEW_TOKEN' }, { site: 'shop', org: 'acme', repository: 'https://github.com/acme/shop' });
  assert.deepEqual(entry, {
    id: 'shop',
    org: 'acme',
    code: { root: 'sites/shop/frontend', repository: 'https://github.com/acme/shop' },
    sources: [{ id: 'content', displayName: 'Project pages', plugin: 'cli-push', owns: ['/'], settings: { root: 'state/shop/pushed/content/current' } }],
    storage: { endpoint: 'https://s3.example', bucket: 'foliwake-acme-shop', region: 'auto', accessKeyEnv: 'KEY_ID', secretKeyEnv: 'KEY_SECRET' },
    stateDir: 'state/shop',
    previewTokenEnv: 'PREVIEW_TOKEN',
  });
});

test('the loader: a server with a template may list no sites; without one it may not', async () => {
  const project = await parseProjectConfig({ raw: { version: 1, addresses, sites: [], provisioning: template }, file: '/srv/foliwake.config.json', env: {} });
  assert.equal(project.sites.size, 0);
  await assert.rejects(parseProjectConfig({ raw: { version: 1, addresses, sites: [] }, file: '/srv/foliwake.config.json', env: {} }), (error) => error instanceof ConfigError && /non-empty list/.test(error.problems.join('\n')));
  await assert.rejects(parseProjectConfig({ raw: { version: 1, sites: [], provisioning: template }, file: '/srv/foliwake.config.json', env: {} }), (error) => error instanceof ConfigError && /needs installation "addresses"/.test(error.problems.join('\n')));
});

test('a created site id always derives a valid {SITE}__PREVIEW_TOKEN, the one its derived token lives under', async () => {
  const { CREATED_SITE_ID, siteCreateInput } = await import('../../dist/core/sites/create-schema.js');
  const { previewTokenEnvOf } = await import('../../dist/server/one-port/preview-tokens.js');
  const { ENV_NAME } = await import('../../dist/sites/config.js');
  // A leading digit made `123ABC__PREVIEW_TOKEN`, which the loader refuses; `--` has no credential namespace.
  for (const site of ['123abc', '1', 'a--b', '-a', 'a-', 'Abc', 'abcdefghijklm']) {
    assert.equal(CREATED_SITE_ID.test(site), false, site);
    assert.equal(siteCreateInput.safeParse({ site, expect: { absent: true } }).success, false, site);
  }
  const ids = [''];
  for (let length = 1; length <= 4; length += 1) for (const prefix of ids.filter((id) => id.length === length - 1)) for (const c of 'a1-') ids.push(prefix + c);
  const created = [...ids.filter((id) => CREATED_SITE_ID.test(id)), 'gadget', 'ultra', 'my-shop2', 'abcdefghijkl'];
  assert.ok(created.includes('a1') && created.includes('a-1') && !created.includes('1a'));
  for (const site of created) {
    const entry = siteEntryOf({ ...template, previewTokenEnv: '{SITE}__PREVIEW_TOKEN' }, { site, org: 'acme', repository: null });
    assert.match(entry.previewTokenEnv, ENV_NAME, site);
    assert.equal(entry.previewTokenEnv, previewTokenEnvOf(site), site);
  }
  const project = await parseProjectConfig({ raw: { version: 1, addresses, sites: [siteEntryOf({ ...template, previewTokenEnv: '{SITE}__PREVIEW_TOKEN' }, { site: 'a1-b', org: 'acme', repository: null })], provisioning: template }, file: '/srv/foliwake.config.json', env: {} });
  assert.equal(project.sites.get('a1-b').previewTokenEnv, 'A1_B__PREVIEW_TOKEN');
});
