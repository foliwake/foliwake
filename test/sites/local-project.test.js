// A local project (audit of 2026-11-18, A1/A2/A4/A6): a site entry without `storage` is what `dev` and
// `page check` need. Its id, state and hosts get defaults; it needs no key variables and no trust;
// work on a bucket refuses it with SITE_HAS_NO_STORAGE. A server's file keeps full entries.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConfigError, chooseSite, loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { SiteHasNoStorageError } from '../../dist/sites/local-project.js';
import { needsNoTrust } from '../../dist/shared/config-trust-free.js';
import { toCoreFailure } from '../../dist/core/errors.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');
const SOURCES = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }];
const MINIMAL = { version: 1, sites: [{ code: { root: '.' }, sources: SOURCES }] };
const PAGE = '---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n';

let dir;
before(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-local-project-')));
});
after(() => rm(dir, { recursive: true, force: true }));

async function writeConfig(config, name = `config-${Math.random().toString(16).slice(2)}.json`) {
  const file = path.join(dir, name);
  await writeFile(file, JSON.stringify(config));
  return file;
}

async function problemsOf(config) {
  try {
    await loadProjectConfig({ file: await writeConfig(config), env: {} });
  } catch (error) {
    assert.ok(error instanceof ConfigError, error.stack);
    return error.problems.join('\n');
  }
  return assert.fail('expected a ConfigError');
}

test('a minimal entry loads: id "site", state ./.foliwake, *.localhost hosts, no storage and no keys', async () => {
  const file = await writeConfig(MINIMAL);
  const project = await loadProjectConfig({ file, env: {} });
  const site = chooseSite(project);
  assert.equal(site.id, 'site');
  assert.equal(site.stateDir, path.join(dir, '.foliwake'));
  assert.deepEqual(site.liveHosts, ['site.localhost']);
  assert.equal(site.previewBaseHost, 'preview.site.localhost');
  assert.equal(site.contentRoot, path.join(dir, 'content'));
  assert.equal(site.store, null);
  assert.equal(site.storageTarget, null);
  assert.deepEqual(site.missingCredentials, []);
});

test('a named id gives the hosts; named state and hosts are kept', async () => {
  const entry = { id: 'blog', code: { root: '.' }, sources: SOURCES };
  const blog = chooseSite(await loadProjectConfig({ file: await writeConfig({ version: 1, sites: [entry] }), env: {} }));
  assert.deepEqual([blog.liveHosts, blog.previewBaseHost], [['blog.localhost'], 'preview.blog.localhost']);
  const own = { ...entry, stateDir: './state', liveHosts: ['blog.test'], previewBaseHost: 'preview.blog.test' };
  const kept = chooseSite(await loadProjectConfig({ file: await writeConfig({ version: 1, sites: [own] }), env: {} }));
  assert.deepEqual([kept.stateDir, kept.liveHosts, kept.previewBaseHost], [path.join(dir, 'state'), ['blog.test'], 'preview.blog.test']);
});

test('work on a bucket refuses a local project with SITE_HAS_NO_STORAGE and the --server hint', async () => {
  const project = await loadProjectConfig({ file: await writeConfig(MINIMAL), env: {} });
  assert.throws(() => selectSite(project), (error) => error instanceof SiteHasNoStorageError && /--server <address>/.test(error.message));
  try {
    selectSite(project);
  } catch (error) {
    const failure = toCoreFailure(error).coreError;
    assert.deepEqual([failure.code, failure.category], ['SITE_HAS_NO_STORAGE', 'refused']);
  }
});

test('a local entry sits beside a full one; a server file still requires storage', async () => {
  const full = { id: 'full', code: { root: '.' }, sources: SOURCES, storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-full' }, stateDir: './full', liveHosts: ['full.localhost'], previewBaseHost: 'preview.full.localhost' };
  const project = await loadProjectConfig({ file: await writeConfig({ version: 1, sites: [MINIMAL.sites[0], full] }), env: {} });
  assert.equal(selectSite(project, 'full').store.bucket, 'foliwake-full');
  assert.equal(chooseSite(project, 'site').store, null);
  const managed = { version: 1, addresses: { liveDomain: 'live.localhost', previewDomain: 'preview.localhost' }, sites: [{ id: 'a', code: { root: '.' }, sources: SOURCES, stateDir: './a' }] };
  assert.match(await problemsOf(managed), /"storage" is required/);
  assert.match(await problemsOf({ version: 1, sites: [{ id: 'x', code: { root: '.' }, sources: SOURCES, storage: null }] }), /"storage" is required/);
});

test('trust: a file that names no credential and no address beyond this computer needs none', async () => {
  assert.equal(needsNoTrust(await writeConfig(MINIMAL)), true);
  const site = MINIMAL.sites[0];
  const needTrust = [
    { ...site, storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a' } },
    { ...site, previewTokenEnv: 'A_TOKEN' },
    { ...site, code: { root: '.', repository: 'https://github.com/example/site.git' } },
    { ...site, code: { root: '.', repository: 'git@github.com:example/site.git' } },
    { ...site, sources: [{ id: 'docs', plugin: 'google-drive-markdown', owns: ['/'], settings: { folderId: 'x' } }] },
    { ...site, sources: [{ ...SOURCES[0], credentials: { token: 'A_TOKEN' } }] },
  ];
  for (const entry of needTrust) assert.equal(needsNoTrust(await writeConfig({ version: 1, sites: [entry] })), false, JSON.stringify(entry));
  assert.equal(needsNoTrust(await writeConfig({ version: 1, cache: { url: 'http://127.0.0.1:8090' }, sites: [site] })), true);
  const broken = path.join(dir, 'broken.json');
  await writeFile(broken, '{');
  assert.equal(needsNoTrust(broken), false, 'not JSON: trust is needed');
});

const run = (cwd, args, home) =>
  new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: home, FOLIWAKE_CONFIG_DIR: path.join(home, 'foliwake'), FOLIWAKE_HOST_LEDGER_DIR: process.env.FOLIWAKE_HOST_LEDGER_DIR, NODE_NO_WARNINGS: '1' };
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('exit', (status) => resolve({ status, out }));
  });

test('CLI: `page check` runs in a minimal project folder without trust; `preview` refuses it', async () => {
  const folder = path.join(dir, 'project');
  const home = path.join(dir, 'home');
  await mkdir(path.join(folder, 'content'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(folder, 'content', 'index.md'), PAGE);
  await mkdir(path.join(folder, 'components', 'note'), { recursive: true });
  const note = { label: { en: 'Note' }, fields: [{ name: 'text', type: 'text' }] };
  await writeFile(path.join(folder, 'components', 'note', 'note.json'), JSON.stringify(note));
  await writeFile(path.join(folder, 'components', 'note', 'note.css'), '[data-component="note"] { margin: 0; }\n');
  await writeFile(path.join(folder, 'foliwake.config.json'), JSON.stringify(MINIMAL));
  const check = await run(folder, ['page', 'check'], home);
  assert.equal(check.status, 0, check.out);
  assert.match(check.out, /found in this folder, names no credentials/);
  assert.match(check.out, /1 page\(s\) checked: 0 error\(s\)/);
  const preview = await run(folder, ['preview', '/'], home);
  assert.notEqual(preview.status, 0, preview.out);
  assert.match(preview.out, /SITE_HAS_NO_STORAGE|has no storage/);
});
