// The site setting `codeRelease` (src/sites/config.ts): `auto` | `manual`, `auto` when absent (new
// and existing sites), validated by the loader for the file and for the site database alike.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ConfigError, loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { hostedServer } from './sites-database-helpers.js';

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-code-release-'));
});
after(async () => {
  closeSiteStores();
  await rm(dir, { recursive: true, force: true });
});

const site = (overrides = {}) => ({
  id: 'a',
  code: { root: '../a-frontend', repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../a-content' } }],
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a' },
  stateDir: './.foliwake/a',
  liveHosts: ['a.localhost'],
  previewBaseHost: 'preview.a.localhost',
  ...overrides,
});

async function load(entry) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(file, JSON.stringify({ version: 1, sites: [entry] }));
  return loadProjectConfig({ file, env: {} });
}

test('codeRelease defaults to auto and accepts auto or manual', async () => {
  assert.equal(selectSite(await load(site()), 'a').codeRelease, 'auto');
  assert.equal(selectSite(await load(site({ codeRelease: 'auto' })), 'a').codeRelease, 'auto');
  assert.equal(selectSite(await load(site({ codeRelease: 'manual' })), 'a').codeRelease, 'manual');
});

test('any other codeRelease is refused by the loader', async () => {
  for (const value of ['Auto', 'on', true, null, 1, { mode: 'auto' }]) {
    const error = await load(site({ codeRelease: value })).then(() => null, (e) => e);
    assert.ok(error instanceof ConfigError, `${JSON.stringify(value)}: ${error}`);
    assert.match(error.problems.join('\n'), /"codeRelease" must be "auto" or "manual"/);
  }
});

test('the site database path validates codeRelease with the same rules', async () => {
  const { file, env } = await hostedServer();
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  const current = await store.get('gadget');
  const write = (value) => writeSites({ configFile: file, store, writes: [{ id: 'gadget', entry: { ...structuredClone(current.entry), codeRelease: value }, expect: { revision: current.revision } }], actor: 'test', action: 'update', env });
  const refused = await write('sometimes').then(() => null, (e) => e);
  assert.ok(refused instanceof ConfigError, String(refused));
  assert.match(refused.problems.join('\n'), /"codeRelease" must be "auto" or "manual"/);
  const written = await write('manual');
  assert.equal(written.sites.gadget, current.revision + 1);
  assert.equal((await store.get('gadget')).entry.codeRelease, 'manual');
});
