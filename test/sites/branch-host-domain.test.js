// `branchHostDomain` (hosted frontend branch previews `<branch>--<site>.<domain>`): explicit per-site
// opt-in, site id limits, no overlap with preview base hosts, no configured
// host of the branch-host form, and no previewUrl on a branch host. The origin
// route table applies the same rules (startSitesOrigin).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createSitesOrigin } from '@foliwake/origin/server';
import { ConfigError, loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { createMemoryStore } from '../../dist/store/memory.js';

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-branch-domain-'));
});
after(() => rm(dir, { recursive: true, force: true }));

const site = (id, overrides = {}) => ({
  id,
  code: { root: `../${id}-frontend`, repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `../${id}-content` } }],
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-${id}` },
  stateDir: `./.foliwake/${id}`,
  liveHosts: [`${id}.foliwake.test`],
  previewBaseHost: `preview-${id}.foliwake.test`,
  ...overrides,
});

async function load(config) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(file, JSON.stringify(config));
  return loadProjectConfig({ file, env: {} });
}

async function problemsOf(config) {
  try {
    await load(config);
  } catch (error) {
    assert.ok(error instanceof ConfigError, error.stack);
    return error.problems.join('\n');
  }
  assert.fail('expected a ConfigError');
}

test('a site opts in with branchHostDomain; sites without it are unchanged', async () => {
  const project = await load({ version: 1, sites: [site('ultra', { branchHostDomain: 'foliwake.test', liveHosts: ['demo.foliwake.test'], previewBaseHost: 'preview.foliwake.test' }), site('b')] });
  assert.equal(selectSite(project, 'ultra').branchHostDomain, 'foliwake.test');
  assert.equal(selectSite(project, 'b').branchHostDomain, null);
});

test('refused: long or ill-formed site ids, domains at or under a preview base host, hosts of the branch-host form', async () => {
  assert.match(await problemsOf({ version: 1, sites: [site('abcdefghijklm', { branchHostDomain: 'foliwake.test' })] }), /at most 12/);
  assert.match(await problemsOf({ version: 1, sites: [site('ab-', { branchHostDomain: 'foliwake.test' })] }), /without a leading or trailing/);
  assert.match(await problemsOf({ version: 1, sites: [site('a', { branchHostDomain: 'Foliwake.Test' })] }), /"branchHostDomain" must be a lowercase host name/);
  assert.match(await problemsOf({ version: 1, sites: [site('a', { branchHostDomain: 'preview-a.foliwake.test' })] }), /falls under preview host/);
  assert.match(await problemsOf({ version: 1, sites: [site('a', { branchHostDomain: 'foliwake.test', liveHosts: ['x--a.foliwake.test'] })] }), /has the form of a branch host/);
  assert.match(await problemsOf({ version: 1, sites: [site('a', { branchHostDomain: 'foliwake.test', previewUrl: 'https://main--a.foliwake.test' })] }), /previewUrl .* is a branch preview host/);
});

test('the origin route table enforces the same rules', () => {
  const store = createMemoryStore();
  const base = { store, previewBaseHost: 'preview.foliwake.test', liveHosts: ['demo.foliwake.test'], authToken: 'x'.repeat(32) };
  assert.ok(createSitesOrigin({ channel: 'preview', sites: [{ id: 'ultra', ...base, branchHostDomain: 'foliwake.test' }], log() {} }));
  assert.throws(() => createSitesOrigin({ channel: 'preview', sites: [{ id: 'abcdefghijklm', ...base, branchHostDomain: 'foliwake.test' }], log() {} }), /at most 12/);
  assert.throws(() => createSitesOrigin({ channel: 'preview', sites: [{ id: 'ultra', ...base, branchHostDomain: 'preview.foliwake.test' }], log() {} }), /falls under preview host/);
  assert.throws(() => createSitesOrigin({ channel: 'preview', sites: [{ id: 'ultra', ...base, liveHosts: ['a--b.foliwake.test'], branchHostDomain: 'foliwake.test' }], log() {} }), /form of a branch host/);
});
