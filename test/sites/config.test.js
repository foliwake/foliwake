// P4M-01: project configuration loading and whole-registry validation.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ConfigError, loadProjectConfig, normalizeEndpoint, selectSite } from '../../dist/sites/config.js';

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-config-'));
});
after(() => rm(dir, { recursive: true, force: true }));

const site = (id, overrides = {}) => ({
  id,
  code: { root: `../${id}-frontend`, repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `../${id}-content` } }],
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-${id}` },
  stateDir: `./.foliwake/${id}`,
  liveHosts: [`${id}.localhost`],
  previewBaseHost: `preview.${id}.localhost`,
  ...overrides,
});

async function load(config, env = {}) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(file, typeof config === 'string' ? config : JSON.stringify(config));
  return loadProjectConfig({ file, env });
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

test('two sites resolve relative paths against the config file, not the working directory', async () => {
  const before = process.cwd();
  process.chdir(os.tmpdir());
  try {
    const project = await load({ version: 1, sites: [site('a'), site('b')] }, { A_KEY: 'k', A_SECRET: 's' });
    const a = selectSite(project, 'a');
    assert.equal(a.codeRoot, path.resolve(dir, '../a-frontend'));
    assert.equal(a.contentRoot, path.resolve(dir, '../a-content'));
    assert.equal(a.stateDir, path.resolve(dir, '.foliwake/a'));
    assert.equal(a.dbPath, path.resolve(dir, '.foliwake/a/publisher.sqlite'));
    assert.equal(a.store.bucket, 'foliwake-a');
    assert.equal(a.storageTarget, 'http://127.0.0.1:8333/foliwake-a');
    assert.deepEqual(a.liveHosts, ['a.localhost']);
    assert.equal(a.defaultBranch, 'main');
    assert.equal(a.originPort, 8080);
    assert.equal(a.previewPort, 8081);
  } finally {
    process.chdir(before);
  }
});

test('secrets come only from the named environment variables', async () => {
  const config = { version: 1, sites: [site('a', { storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a', accessKeyEnv: 'A_KEY', secretKeyEnv: 'A_SECRET' }, previewTokenEnv: 'A_TOKEN' })] };
  const a = selectSite(await load(config, { A_KEY: 'key-a', A_SECRET: 'secret-a', A_TOKEN: 't'.repeat(32) }));
  assert.deepEqual([a.store.accessKeyId, a.store.secretAccessKey, a.previewToken], ['key-a', 'secret-a', 't'.repeat(32)]);
  assert.match(await problemsOf({ version: 1, sites: [site('a', { storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a', accessKeyEnv: 'abc-not-env' } })] }), /environment variable name/);
});

test('selection: one site needs no --site; several require it; unknown ids fail', async () => {
  assert.equal(selectSite(await load({ version: 1, sites: [site('a')] })).id, 'a');
  const two = await load({ version: 1, sites: [site('a'), site('b')] });
  assert.throws(() => selectSite(two), /2 sites are configured; choose one with --site/);
  assert.throws(() => selectSite(two, 'c'), /unknown site "c"/);
});

test('the registry is rejected as a whole for duplicates and overlaps', async () => {
  const cases = [
    [[site('a'), site('a', { storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'other' }, stateDir: './x', liveHosts: ['x.localhost'], previewBaseHost: 'p.x.localhost' })], /site id "a" is used twice/],
    [[site('a'), site('b', { storage: { endpoint: 'HTTP://127.0.0.1:8333/', bucket: 'foliwake-a' } })], /same storage target/],
    [[site('a'), site('b', { stateDir: './.foliwake/a/../a' })], /same stateDir/],
    [[site('a'), site('b', { liveHosts: ['a.localhost'] })], /assigned to both/],
    [[site('a'), site('b', { previewBaseHost: 'x.preview.a.localhost' })], /overlaps preview host/],
    [[site('a'), site('b', { liveHosts: ['live.preview.a.localhost'] })], /falls under preview host/],
  ];
  for (const [sites, pattern] of cases) assert.match(await problemsOf({ version: 1, sites }), pattern);
});

test('shape errors are reported before anything else', async () => {
  assert.match(await problemsOf('{not json'), /invalid JSON/);
  assert.match(await problemsOf({ version: 2, sites: [site('a')] }), /"version" must be 1/);
  assert.match(await problemsOf({ version: 1, sites: [] }), /non-empty list/);
  assert.match(await problemsOf({ version: 1, sites: [site('A b')] }), /"id" must match/);
  assert.match(await problemsOf({ version: 1, sites: [site('a', { liveHosts: ['A.localhost:8080'] })] }), /invalid live host/);
  assert.match(await problemsOf({ version: 1, sites: [site('a', { storage: { endpoint: 'http://user:pw@127.0.0.1:8333', bucket: 'foliwake-a' } })] }), /without credentials/);
  assert.match(await problemsOf({ version: 1, sites: [site('a', { extra: 1 })] }), /unknown key "extra"/);
});

test('endpoint normalization treats default ports and case as equal', () => {
  assert.equal(normalizeEndpoint('HTTPS://Example.com/'), 'https://example.com:443');
  assert.equal(normalizeEndpoint('http://127.0.0.1:8333'), 'http://127.0.0.1:8333');
});

test('media: absent is the engine; cdn needs an https origin as cdnBase', async () => {
  const plain = await load({ version: 1, sites: [site('a')] });
  assert.deepEqual(plain.sites.get('a').imageResize, { by: 'engine' });
  const engine = await load({ version: 1, sites: [site('a', { media: { resize: 'engine' } })] });
  assert.deepEqual(engine.sites.get('a').imageResize, { by: 'engine' });
  const cdn = await load({ version: 1, sites: [site('a', { media: { resize: 'cdn', cdnBase: 'https://media.example.net/' } })] });
  assert.deepEqual(cdn.sites.get('a').imageResize, { by: 'cdn', cdnBase: 'https://media.example.net' });
  const problems = async (media) => problemsOf({ version: 1, sites: [site('a', { media })] });
  assert.match(await problems({ resize: 'cdn' }), /"media\.cdnBase" must be an https:\/\/ address with a host name only/);
  assert.match(await problems({ resize: 'cdn', cdnBase: 'http://media.example.com' }), /"media\.cdnBase" must be an https:\/\//);
  assert.match(await problems({ resize: 'cdn', cdnBase: 'https://media.example.com/images' }), /"media\.cdnBase" must be an https:\/\//);
  assert.match(await problems({ resize: 'cdn', cdnBase: 'https://media.example.com?x=1' }), /"media\.cdnBase" must be an https:\/\//);
  assert.match(await problems({ resize: 'cdn', cdnBase: 'https://user:pw@media.example.com' }), /"media\.cdnBase" .*credentials/);
  assert.match(await problems({ resize: 'cdn', cdnBase: 'https://[::1]' }), /"media\.cdnBase" .*not an IP address/);
  assert.match(await problems({ resize: 'cdn', cdnBase: 'https://192.0.2.1' }), /"media\.cdnBase" .*not an IP address/);
  assert.match(await problems({ resize: 'cdn', cdnBase: 'https://media.example.com:8443' }), /"media\.cdnBase" .*no port/);
  assert.match(await problems({ resize: 'engine', cdnBase: 'https://media.example.com' }), /"media\.cdnBase" is used only with "resize": "cdn"/);
  assert.match(await problems({ resize: 'imgix' }), /"media\.resize" must be "engine" or "cdn"/);
  assert.match(await problems({ resize: 'cdn', cdnBase: 'https://m.example.com', widths: [1] }), /unknown key "media\.widths"/);
  assert.match(await problems('cdn'), /"media" must be/);
  // media.loading: lazy (default) or eager, alone or with resize.
  assert.equal(plain.sites.get('a').imageLoading, 'lazy');
  assert.equal(cdn.sites.get('a').imageLoading, 'lazy');
  const eager = await load({ version: 1, sites: [site('a', { media: { loading: 'eager' } })] });
  assert.equal(eager.sites.get('a').imageLoading, 'eager');
  assert.deepEqual(eager.sites.get('a').imageResize, { by: 'engine' });
  assert.match(await problems({ loading: 'auto' }), /"media\.loading" must be "lazy" or "eager"/);
});

test('A5: the local test keys go only to a loopback endpoint; any other endpoint names its key variables', async () => {
  for (const endpoint of ['http://127.0.0.1:8333', 'http://localhost:9000', 'http://minio.localhost:9000', 'http://[::1]:8333']) {
    const a = selectSite(await load({ version: 1, sites: [site('a', { storage: { endpoint, bucket: 'foliwake-a' } })] }));
    assert.equal(a.store.accessKeyId, 'foliwake-local-access', endpoint);
  }
  for (const endpoint of ['https://acc.r2.cloudflarestorage.com', 'http://minio:9000', 'http://10.0.0.5:8333']) {
    const problems = await problemsOf({ version: 1, sites: [site('a', { storage: { endpoint, bucket: 'foliwake-a' } })] });
    assert.match(problems, /is not on this computer: name its key variables with "storage.accessKeyEnv"/, endpoint);
  }
  const named = { endpoint: 'https://acc.r2.cloudflarestorage.com', bucket: 'foliwake-a', accessKeyEnv: 'A_KEY', secretKeyEnv: 'A_SECRET' };
  const a = selectSite(await load({ version: 1, sites: [site('a', { storage: named })] }, { A_KEY: 'k', A_SECRET: 's' }));
  assert.deepEqual([a.store.accessKeyId, a.store.secretAccessKey], ['k', 's']);
});
