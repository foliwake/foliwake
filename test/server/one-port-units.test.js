// `foliwake server` parts without a process: routing, settings, generated secrets, the first-start
// configuration, and the preview hand-over (with a fake sign-in).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ensureDataEnv, loadDataEnv } from '../../dist/server/one-port/data-env.js';
import { createSitesOrigin } from '@foliwake/origin/server';
import YAML from 'yaml';

import { openServerAuth } from '../../dist/auth/server-auth.js';
import { ownerSignIn, prepareDataDir, serverConfigTemplate } from '../../dist/server/one-port/first-start.js';
import { assertStrongPreviewTokens, derivedPreviewToken, previewTokenEnvOf, supplyPreviewTokens } from '../../dist/server/one-port/preview-tokens.js';
import { startOriginSet } from '../../dist/server/one-port/origins.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { createPreviewGate } from '../../dist/server/one-port/preview-gate.js';
import { PREVIEW_ACCESS_PATH, routeOf } from '../../dist/server/one-port/routes.js';
import { SettingsError, publicPortOf, serverSettings } from '../../dist/server/one-port/settings.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-one-port-units-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

describe('routes', () => {
  const table = { adminHost: 'localhost', previewDomain: 'preview.localhost' };
  test('the public origin host: API paths to the API, the rest to the dashboard', () => {
    for (const p of ['/api/auth/device/code', '/device', '/device/approve', '/api/version']) assert.equal(routeOf('localhost:8080', p, table), 'api', p);
    // Core over HTTP: the CLI's Bearer token → the API; the dashboard's session (no token) → the admin's own /api/rpc.
    for (const p of ['/api/rpc', '/api/rpc/sites.list']) {
      assert.equal(routeOf('localhost:8080', p, table, 'Bearer fwk_abc'), 'api', p);
      assert.equal(routeOf('localhost:8080', p, table), 'admin', p);
      assert.equal(routeOf('localhost:8080', p, table, 'Basic eDp5'), 'admin', p);
    }
    for (const p of ['/', '/api/session', '/api/sites/x/status', '/auth/sign-in', '/assets/app.js', '/devices']) assert.equal(routeOf('localhost:8080', p, table), 'admin', p);
    // Files and originals: with the CLI's Bearer key only; the dashboard's /api/sites/… has no files/ and no media/.
    const files = ['/api/sites/acme/files/batch', '/api/sites/acme/files/uploads/up_1/parts/2'];
    for (const p of [...files, '/api/sites/acme/media/items/as_1/versions/2']) {
      assert.equal(routeOf('localhost:8080', p, table, 'Bearer fwk_abc'), 'api', p);
      assert.equal(routeOf('localhost:8080', p, table), 'admin', p);
    }
    assert.equal(routeOf('localhost:8080', '/api/sites/acme/status', table, 'Bearer fwk_abc'), 'admin');
    assert.equal(routeOf('localhost:8080', PREVIEW_ACCESS_PATH, table), 'preview-access');
  });
  test('preview hosts, live hosts, custom hosts and bad Host headers', () => {
    assert.equal(routeOf('mytest.preview.localhost:8080', '/', table), 'preview');
    assert.equal(routeOf('feature--mytest--default.preview.localhost', '/x', table), 'preview');
    assert.equal(routeOf('mytest.preview.localhost:8080', PREVIEW_ACCESS_PATH, table), 'preview-enter');
    assert.equal(routeOf('mytest.preview.localhost:8080', '/_foliwake/view/1AbCdEfGhIjK', table), 'preview-view');
    assert.equal(routeOf('mytest.preview.localhost:8080', '/_foliwake/viewer', table), 'preview', 'only the view prefix');
    assert.equal(routeOf('localhost:8080', '/_foliwake/view/1AbCdEfGhIjK', table), 'admin', 'not on the dashboard host');
    assert.equal(routeOf('mytest.live.localhost:8080', '/', table), 'live');
    assert.equal(routeOf('www.example.com', '/api/rpc', table), 'live', 'API paths only on the public origin');
    assert.equal(routeOf('127.0.0.1:8080', '/', table), 'live');
    for (const bad of [undefined, '', 'a b', 'x:y', '[::1]:8080']) assert.equal(routeOf(bad, '/', table), null, String(bad));
  });
  test('the review host: to the integration when the table names it, else live', () => {
    const withReview = { ...table, historyDomain: 'history.localhost', reviewHost: 'review.localhost' };
    for (const p of ['/integration/v1/connections/x/capabilities', '/review/rt_x/', '/media/a.jpg', '/']) {
      assert.equal(routeOf('review.localhost:8080', p, withReview), 'integration', p);
    }
    assert.equal(routeOf('review.localhost:8080', '/', table), 'live', 'no integration: no review route');
    assert.equal(routeOf('x.review.localhost', '/', withReview), 'live', 'one host, not a domain');
  });
  test('history hosts: to the history when the table names its domain, else live', () => {
    const withHistory = { ...table, historyDomain: 'history.localhost' };
    const host = `r-${'a'.repeat(32)}--mytest.history.localhost:8080`;
    for (const p of ['/', '/_foliwake-history/enter', '/api/rpc']) {
      assert.equal(routeOf(host, p, withHistory), 'history', p);
    }
    assert.equal(routeOf('history.localhost:8080', '/', withHistory), 'live', 'the bare domain is no history host');
    assert.equal(routeOf(host, '/', table), 'live', 'no history domain: no history route');
    assert.equal(routeOf('mytest.preview.localhost', '/', withHistory), 'preview');
    assert.equal(routeOf('localhost:8080', '/', withHistory), 'admin');
  });
});

describe('settings', () => {
  test('defaults: /data, port 8080, localhost domains, the filesystem store', () => {
    const s = serverSettings({});
    assert.equal(s.dataDir, '/data');
    assert.equal(s.port, 8080);
    assert.equal(s.listenHost, '127.0.0.1');
    assert.equal(s.publicOrigin, 'http://localhost:8080');
    assert.equal(s.liveDomain, 'live.localhost');
    assert.equal(s.previewDomain, 'preview.localhost');
    assert.equal(s.historyDomain, 'history.localhost');
    assert.equal(s.reviewHost, 'review.localhost');
    assert.equal(s.scheme, 'http');
    assert.equal(s.ownerEmail, null, 'no invented owner: required at the first start');
    assert.deepEqual(s.storage, { endpoint: 'file:///data/storage', bucket: 'foliwake-{org}-{site}', createBucket: true });
  });
  test('a domain behind HTTPS and S3 storage; empty values count as unset', () => {
    const s = serverSettings({ FOLIWAKE_PUBLIC_ORIGIN: 'https://foliwake.example.com', FOLIWAKE_DOMAIN: 'Example.com', FOLIWAKE_OWNER_EMAIL: '', FOLIWAKE_STORAGE_ENDPOINT: 'https://acc.r2.cloudflarestorage.com', FOLIWAKE_STORAGE_REGION: 'auto', FOLIWAKE_STORAGE_ACCESS_KEY_ID: 'a', FOLIWAKE_STORAGE_SECRET_ACCESS_KEY: 'b', FOLIWAKE_STORAGE_CREATE_BUCKETS: '0' });
    assert.equal(s.liveDomain, 'live.example.com');
    assert.equal(s.historyDomain, 'history.example.com');
    assert.equal(s.reviewHost, 'review.example.com');
    assert.equal(s.scheme, 'https');
    assert.equal(s.ownerEmail, null);
    assert.deepEqual(s.storage, { endpoint: 'https://acc.r2.cloudflarestorage.com', bucket: 'foliwake-{org}-{site}', region: 'auto', accessKeyEnv: 'FOLIWAKE_STORAGE_ACCESS_KEY_ID', secretKeyEnv: 'FOLIWAKE_STORAGE_SECRET_ACCESS_KEY', createBucket: false });
    assert.ok(!JSON.stringify(s).includes('"b"'), 'no secret value in the settings');
  });
  test('history domain: FOLIWAKE_HISTORY_DOMAIN, lowercase', () => {
    const env = { FOLIWAKE_DOMAIN: 'example.com', FOLIWAKE_HISTORY_DOMAIN: 'Past.Example.com' };
    assert.equal(serverSettings(env).historyDomain, 'past.example.com');
  });
  const historyRefusals = [
    { FOLIWAKE_HISTORY_DOMAIN: 'bad domain' },
    { FOLIWAKE_HISTORY_DOMAIN: 'live.localhost' },
    { FOLIWAKE_HISTORY_DOMAIN: 'x.preview.localhost' },
    { FOLIWAKE_HISTORY_DOMAIN: 'localhost' },
    { FOLIWAKE_REVIEW_HOST: 'bad host' },
    { FOLIWAKE_REVIEW_HOST: 'localhost' },
    { FOLIWAKE_REVIEW_HOST: 'x.live.localhost' },
    { FOLIWAKE_REVIEW_HOST: 'x.history.localhost' },
  ];
  test('review host: FOLIWAKE_REVIEW_HOST, lowercase', () => {
    const env = { FOLIWAKE_DOMAIN: 'example.com', FOLIWAKE_REVIEW_HOST: 'Drupal-Review.Example.com' };
    assert.equal(serverSettings(env).reviewHost, 'drupal-review.example.com');
  });
  test('history domain and review host refusals', () => {
    for (const env of historyRefusals) assert.throws(() => serverSettings(env), SettingsError, JSON.stringify(env));
  });
  test('refusals', () => {
    for (const env of [{ FOLIWAKE_PORT: 'x' }, { FOLIWAKE_PUBLIC_ORIGIN: 'https://a.example/path' }, { FOLIWAKE_DOMAIN: 'bad domain' }, { FOLIWAKE_STORAGE_ENDPOINT: 'https://s3.example' }, { FOLIWAKE_STORAGE_ENDPOINT: 'ftp://x' }, { FOLIWAKE_OWNER_EMAIL: 'not-an-address' }]) {
      assert.throws(() => serverSettings(env), SettingsError, JSON.stringify(env));
    }
  });
});

describe('first start', () => {
  test('secrets are generated once, private, and the environment wins', () => {
    const dir = path.join(tmp, 'env');
    mkdirSync(dir, { recursive: true });
    const first = ensureDataEnv(dir);
    const token = first.get('FOLIWAKE_PREVIEW_SECRET');
    assert.ok(token.length >= 40);
    assert.equal(statSync(path.join(dir, 'foliwake.env')).mode & 0o777, 0o600);
    assert.equal(ensureDataEnv(dir).get('FOLIWAKE_PREVIEW_SECRET'), token, 'kept on the next start');
    const env = { FOLIWAKE_PREVIEW_SECRET: 'mine' };
    loadDataEnv(dir, env);
    assert.equal(env.FOLIWAKE_PREVIEW_SECRET, 'mine');
    const fresh = {};
    loadDataEnv(dir, fresh);
    assert.equal(fresh.FOLIWAKE_PREVIEW_SECRET, token);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');
    writeFileSync(path.join(dir, 'foliwake.env'), 'FOLIWAKE_X=$(rm -rf /)\n', { mode: 0o600 });
    assert.throws(() => loadDataEnv(dir, {}), /not FOLIWAKE_NAME=value/);
  });

  test('the server configuration: server mode (no sites in the file), managed addresses, sites.create\'s template', () => {
    assert.deepEqual(serverConfigTemplate(serverSettings({})), {
      version: 1,
      addresses: { liveDomain: 'live.localhost', previewDomain: 'preview.localhost', scheme: 'http' },
      siteStore: { kind: 'sqlite' },
      provisioning: { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: 'file:///data/storage', bucket: 'foliwake-{org}-{site}', createBucket: true }, previewTokenEnv: '{SITE}__PREVIEW_TOKEN' },
    });
    const s3 = serverConfigTemplate(serverSettings({ FOLIWAKE_STORAGE_ENDPOINT: 'https://acc.r2.cloudflarestorage.com', FOLIWAKE_STORAGE_REGION: 'auto', FOLIWAKE_STORAGE_ACCESS_KEY_ID: 'a', FOLIWAKE_STORAGE_SECRET_ACCESS_KEY: 'b', FOLIWAKE_STORAGE_CREATE_BUCKETS: '0' }));
    assert.deepEqual(s3.provisioning.storage, { endpoint: 'https://acc.r2.cloudflarestorage.com', bucket: 'foliwake-{org}-{site}', region: 'auto', accessKeyEnv: 'FOLIWAKE_STORAGE_ACCESS_KEY_ID', secretKeyEnv: 'FOLIWAKE_STORAGE_SECRET_ACCESS_KEY', createBucket: false });
  });

  test('prepareDataDir: a private folder and the server configuration, written once and never rewritten', async () => {
    const data = path.join(tmp, 'data');
    const env = {};
    const first = await prepareDataDir(serverSettings({}, { dataDir: data }), env);
    assert.equal(first.created, true);
    assert.equal(statSync(data).mode & 0o777, 0o700);
    assert.ok(env.FOLIWAKE_PREVIEW_SECRET);
    assert.deepEqual(JSON.parse(readFileSync(first.configFile, 'utf8')).siteStore, { kind: 'sqlite' });
    const project = await loadProjectConfig({ file: first.configFile, env: {} });
    assert.equal(project.sites.size, 0);
    assert.ok(project.siteStore, 'server mode');
    writeFileSync(first.configFile, '{"kept": true}\n');
    assert.equal((await prepareDataDir(serverSettings({}, { dataDir: data }), {})).created, false);
    assert.equal(readFileSync(first.configFile, 'utf8'), '{"kept": true}\n', 'an existing configuration is never rewritten');
  });

  test('storage settings changed after the first start: a set FOLIWAKE_STORAGE_* wins over the file', async () => {
    const data = path.join(tmp, 'drift');
    const first = await prepareDataDir(serverSettings({}, { dataDir: data }), {});
    assert.deepEqual(first.warnings, []);
    const original = JSON.parse(readFileSync(first.configFile, 'utf8'));
    assert.deepEqual((await prepareDataDir(serverSettings({}, { dataDir: data }), {})).warnings, [], 'the same settings: no change');
    const s3 = { FOLIWAKE_STORAGE_ENDPOINT: 'https://user:pw@acc.r2.cloudflarestorage.com', FOLIWAKE_STORAGE_BUCKET: 'other-{site}', FOLIWAKE_STORAGE_ACCESS_KEY_ID: 'key-value', FOLIWAKE_STORAGE_SECRET_ACCESS_KEY: 'secret-value' };
    const again = await prepareDataDir(serverSettings(s3, { dataDir: data }), {});
    assert.equal(again.created, false);
    const replaced = JSON.parse(readFileSync(first.configFile, 'utf8'));
    assert.equal(replaced.provisioning.storage.bucket, 'other-{site}', 'the environment wins');
    assert.equal(replaced.provisioning.storage.accessKeyEnv, 'FOLIWAKE_STORAGE_ACCESS_KEY_ID', 'key names only');
    assert.deepEqual({ ...replaced, provisioning: { ...replaced.provisioning, storage: original.provisioning.storage } }, original, 'nothing else changed');
    assert.equal(again.warnings.length, 1);
    const [line] = again.warnings;
    for (const part of ['replaced "provisioning.storage"', 'bucket: "foliwake-{org}-{site}" -> "other-{site}"', 'accessKeyEnv:', 'existing sites keep']) assert.ok(line.includes(part), part);
    for (const secret of ['key-value', 'secret-value', 'user:', ':pw@']) assert.ok(!line.includes(secret), `no ${secret} in the line`);
    assert.ok(!/region|createBucket/.test(line), 'only the fields that differ');
    // No FOLIWAKE_STORAGE_* set: the file stays, even when it differs from the defaults.
    const edited = { ...replaced, provisioning: { ...replaced.provisioning, storage: { ...original.provisioning.storage, bucket: 'edited-{site}' } } };
    writeFileSync(first.configFile, `${JSON.stringify(edited)}\n`);
    assert.deepEqual((await prepareDataDir(serverSettings({}, { dataDir: data }), {})).warnings, []);
    assert.equal(JSON.parse(readFileSync(first.configFile, 'utf8')).provisioning.storage.bucket, 'edited-{site}');
  });
});

describe('first start across processes and the owner', () => {
  test('two starts at once: one secret, one configuration, nothing half-written (start lock)', async () => {
    const data = path.join(tmp, 'race');
    const script = `const { prepareDataDir } = await import(${JSON.stringify(path.join(REPO, 'dist/server/one-port/first-start.js'))});
      const { serverSettings } = await import(${JSON.stringify(path.join(REPO, 'dist/server/one-port/settings.js'))});
      const env = {};
      const r = await prepareDataDir(serverSettings({}, { dataDir: process.argv[1] }), env);
      process.stdout.write(JSON.stringify({ created: r.created, secret: env.FOLIWAKE_PREVIEW_SECRET }));`;
    const run = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, data], { env: { ...process.env, NODE_NO_WARNINGS: '1' } });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
    });
    const results = await Promise.all([run(), run(), run()]);
    assert.equal(new Set(results.map((r) => r.secret)).size, 1, 'every start sees the same generated secret');
    assert.equal(results.filter((r) => r.created).length, 1, 'one start wrote the configuration');
    assert.deepEqual(JSON.parse(readFileSync(path.join(data, 'foliwake.config.json'), 'utf8')).siteStore, { kind: 'sqlite' });
    assert.deepEqual(readdirSync(data).filter((f) => f.endsWith('.tmp')), []);
  });

  test('an explicit FOLIWAKE_PREVIEW_SECRET shorter than 32 characters stops the start', async () => {
    const data = path.join(tmp, 'weak');
    await assert.rejects(prepareDataDir(serverSettings({}, { dataDir: data }), { FOLIWAKE_PREVIEW_SECRET: 'short' }), (e) => e instanceof SettingsError && /at least 32/.test(e.message));
    await prepareDataDir(serverSettings({}, { dataDir: data }), { FOLIWAKE_PREVIEW_SECRET: 'k'.repeat(32) });
  });

  test('the sign-in secret is made under the start lock with the rest', async () => {
    const data = path.join(tmp, 'auth-secret');
    await prepareDataDir(serverSettings({}, { dataDir: data }), {});
    const file = path.join(data, '.foliwake.config.json.auth', 'secret');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(readFileSync(file, 'utf8').trim().length >= 32);
  });

  test('the owner: FOLIWAKE_OWNER_EMAIL required at the first start; a fresh link at every start until the first sign-in', async () => {
    const dir = path.join(tmp, 'owner');
    mkdirSync(dir, { recursive: true });
    const auth = await openServerAuth({ configFile: path.join(dir, 'foliwake.config.json'), publicOrigin: 'http://localhost:8080', env: { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) } });
    try {
      await assert.rejects(ownerSignIn(auth, null), SettingsError);
      const first = await ownerSignIn(auth, 'owner@example.com');
      assert.equal(first.email, 'owner@example.com');
      const second = await ownerSignIn(auth, null);
      assert.ok(second?.link && second.link !== first.link, 'not signed in yet: a new link, the e-mail no longer needed');
      auth.accounts.accountFor({ provider: 'builtin', subject: 'subject-1', email: 'owner@example.com', emailVerified: true });
      assert.equal(await ownerSignIn(auth, 'owner@example.com'), null, 'signed in once: no more links');
    } finally {
      await auth.close();
    }
  });
});

describe('per-site preview tokens', () => {
  test('derived per site, only for the site\'s own <SITE>__PREVIEW_TOKEN, never over an explicit value', () => {
    assert.equal(previewTokenEnvOf('my-test'), 'MY_TEST__PREVIEW_TOKEN');
    assert.equal(previewTokenEnvOf('a--b'), null);
    const a = derivedPreviewToken('k'.repeat(43), 'acme');
    const b = derivedPreviewToken('k'.repeat(43), 'victim');
    assert.notEqual(a, b);
    assert.ok(a.length >= 32);
    const project = { sites: new Map([
      ['acme', { id: 'acme', previewTokenEnv: 'ACME__PREVIEW_TOKEN' }],
      ['victim', { id: 'victim', previewTokenEnv: 'VICTIM__PREVIEW_TOKEN' }],
      ['shared', { id: 'shared', previewTokenEnv: 'FOLIWAKE_PREVIEW_TOKEN' }],
      ['set', { id: 'set', previewTokenEnv: 'SET__PREVIEW_TOKEN' }],
    ]) };
    const env = { FOLIWAKE_PREVIEW_SECRET: 'k'.repeat(43), SET__PREVIEW_TOKEN: 'explicit' };
    assert.equal(supplyPreviewTokens(project, env), true);
    assert.equal(env.ACME__PREVIEW_TOKEN, a);
    assert.equal(env.VICTIM__PREVIEW_TOKEN, b);
    assert.equal(env.FOLIWAKE_PREVIEW_TOKEN, undefined, 'a name outside the site namespace is not derived');
    assert.equal(env.SET__PREVIEW_TOKEN, 'explicit');
    assert.equal(supplyPreviewTokens(project, env), false, 'nothing more to add');
  });

  test('a preview token set by hand must have 32 characters; the refusal names the variable, never the value', () => {
    const site = (id, previewToken) => [id, { id, previewTokenEnv: `${id.toUpperCase()}__PREVIEW_TOKEN`, previewToken }];
    const strong = { sites: new Map([site('open', null), site('derived', derivedPreviewToken('k'.repeat(43), 'derived')), site('hand', 'h'.repeat(32))]) };
    assert.doesNotThrow(() => assertStrongPreviewTokens(strong));
    for (const weak of ['short-guessable', 'h'.repeat(31), '']) {
      const project = { sites: new Map([site('hand', 'h'.repeat(32)), site('weak', weak)]) };
      assert.throws(() => assertStrongPreviewTokens(project), (error) => {
        assert.match(error.message, /WEAK__PREVIEW_TOKEN/);
        assert.match(error.message, /32 characters/);
        if (weak) assert.ok(!error.message.includes(weak), 'the value is never shown');
        return true;
      });
    }
  });

  test('foliwake server origins refuse to start with a short hand-set preview token', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-weak-token-'));
    const configFile = path.join(dir, 'foliwake.config.json');
    const source = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } };
    const site = { id: 'weak', code: { root: './weak', repository: null }, sources: [source], stateDir: './state', liveHosts: ['weak.localhost'] };
    const storage = { endpoint: `file://${dir}/storage`, bucket: 'foliwake-weak' };
    const preview = { previewBaseHost: 'preview.weak.localhost', previewTokenEnv: 'WEAK__PREVIEW_TOKEN' };
    writeFileSync(configFile, JSON.stringify({ version: 1, sites: [{ ...site, storage, ...preview }] }));
    process.env.WEAK__PREVIEW_TOKEN = 'short';
    try {
      await assert.rejects(startOriginSet({ configFile, log: () => {} }), /WEAK__PREVIEW_TOKEN.*32 characters/);
    } finally {
      delete process.env.WEAK__PREVIEW_TOKEN;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('preview hand-over', () => {
  // The preview listener's own routing decides the site: `feature--victim--acme` is victim's
  // branch host only when victim belongs to acme, never acme's.
  const store = { get: async () => ({ status: 'missing' }) };
  const originSite = (id, org) => ({ id, store, previewBaseHost: `${id}.preview.localhost`, branchHostDomain: 'preview.localhost', org, authToken: `${id}-token-`.padEnd(40, 'x') });
  const preview = createSitesOrigin({ channel: 'preview', sites: [originSite('acme', 'acme'), originSite('victim', 'other'), originSite('mytest', 'default')], log: () => {} });
  const sites = new Map([
    ['acme', { id: 'acme', org: 'acme', previewToken: 'acme-token' }],
    ['victim', { id: 'victim', org: 'other', previewToken: 'victim-token' }],
    ['mytest', { id: 'mytest', org: 'default', previewToken: 't'.repeat(43) }],
  ]);
  const previewSite = async (host) => sites.get(preview.siteOf(host)) ?? null;

  test('the listener\'s routing: base host, a branch label, org branch hosts; a forged org is no site', async () => {
    assert.equal((await previewSite('mytest.preview.localhost:8080')).id, 'mytest');
    assert.equal((await previewSite('feature.mytest.preview.localhost')).id, 'mytest');
    assert.equal((await previewSite('feature--mytest--default.preview.localhost')).id, 'mytest');
    assert.equal(await previewSite('feature--victim--acme.preview.localhost'), null, 'victim is not in acme');
    assert.equal((await previewSite('feature--victim--other.preview.localhost')).id, 'victim');
    assert.equal(await previewSite('nope.preview.localhost'), null);
  });

  function fakeRes() {
    const res = { statusCode: 200, headers: {}, body: '', setHeader: (k, v) => (res.headers[k.toLowerCase()] = v), writeHead: (s, h) => { res.statusCode = s; Object.assign(res.headers, Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), v]))); }, end: (b) => (res.body = b ?? '') };
    return res;
  }
  const fakeReq = (url, headers = {}) => ({ url, method: 'GET', headers, socket: { remoteAddress: '127.0.0.1' } });
  const ACME_ONLY = { principal: 'a', installation: false, memberships: [{ org: 'acme', role: 'author', live: false, sites: null }] };

  function gateFor({ signedIn = 'owner', grant = { principal: 'a', installation: false, memberships: [{ org: 'default', role: 'author', live: false, sites: null }] }, scheme = 'http', publicOrigin = 'http://localhost:8080' } = {}) {
    const auth = {
      adapter: { identify: async () => (signedIn ? { email: `${signedIn}@x.test` } : null), signInUrl: (r) => `/auth/sign-in?returnTo=${encodeURIComponent(r)}` },
      accounts: { accountFor: () => ({ id: 'acc' }), grantOf: () => grant },
    };
    return createPreviewGate({ auth: () => auth, publicOrigin, previewDomain: 'preview.localhost', scheme, previewSite });
  }
  const accessFor = async (gate, to) => {
    const res = fakeRes();
    await gate.access(fakeReq(`${PREVIEW_ACCESS_PATH}?to=${encodeURIComponent(to)}`, { host: 'localhost:8080' }), res);
    return res;
  };

  test('a browser without credentials goes to the access page; scripts reach the origin (401 there)', async () => {
    const gate = gateFor();
    const res = fakeRes();
    assert.equal(await gate.pass(fakeReq('/a?b=1', { host: 'mytest.preview.localhost:8080', accept: 'text/html' }), res), false);
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, `http://localhost:8080${PREVIEW_ACCESS_PATH}?to=${encodeURIComponent('http://mytest.preview.localhost:8080/a?b=1')}`);
    const script = fakeReq('/', { host: 'mytest.preview.localhost:8080' });
    assert.equal(await gate.pass(script, fakeRes()), true);
    assert.equal(script.headers.authorization, undefined);
    const own = `Basic ${Buffer.from('preview:x').toString('base64')}`;
    const withToken = fakeReq('/', { host: 'mytest.preview.localhost:8080', authorization: own, accept: 'text/html' });
    assert.equal(await gate.pass(withToken, fakeRes()), true);
    assert.equal(withToken.headers.authorization, own, 'own credentials are left alone');
    const bearer = fakeReq('/', { host: 'mytest.preview.localhost:8080', authorization: 'Bearer grant', accept: 'text/html' });
    assert.equal(await gate.pass(bearer, fakeRes()), true, 'a branch grant goes to the origin');
  });

  test('signed in with access: ticket → cookie (once, origin-bound) → that site\'s credential is added', async () => {
    const gate = gateFor();
    const access = await accessFor(gate, 'http://mytest.preview.localhost:8080/docs?x=1');
    assert.equal(access.statusCode, 302);
    const ticketUrl = new URL(access.headers.location);
    assert.equal(ticketUrl.origin, 'http://mytest.preview.localhost:8080');
    assert.equal(ticketUrl.searchParams.get('to'), '/docs?x=1');
    const enterPath = `${ticketUrl.pathname}${ticketUrl.search}`;
    for (const host of ['other.preview.localhost:8080', 'mytest.preview.localhost:9443', 'mytest.preview.localhost']) {
      const wrong = fakeRes();
      gate.enter(fakeReq(enterPath, { host }), wrong);
      assert.equal(wrong.statusCode, 403, `a ticket is bound to its exact origin, not ${host}`);
    }
    const enter = fakeRes();
    gate.enter(fakeReq(enterPath, { host: 'mytest.preview.localhost:8080' }), enter);
    assert.equal(enter.statusCode, 302);
    assert.equal(enter.headers.location, '/docs?x=1');
    assert.match(enter.headers['set-cookie'], /^foliwake_preview=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200$/);
    const again = fakeRes();
    gate.enter(fakeReq(enterPath, { host: 'mytest.preview.localhost:8080' }), again);
    assert.equal(again.statusCode, 403, 'a ticket works once');
    const cookie = enter.headers['set-cookie'].split(';')[0];
    const req = fakeReq('/docs', { host: 'mytest.preview.localhost:8080', cookie });
    assert.equal(await gate.pass(req, fakeRes()), true);
    assert.equal(req.headers.authorization, `Basic ${Buffer.from(`preview:${'t'.repeat(43)}`).toString('base64')}`);
    // Behind an outer proxy with its own Basic sign-in: the cookie replaces that credential; without the
    // cookie a browser is sent through the hand-over instead of the origin's 401.
    const outer = `Basic ${Buffer.from('owner:team-password').toString('base64')}`;
    const proxied = fakeReq('/docs', { host: 'mytest.preview.localhost:8080', cookie, authorization: outer });
    assert.equal(await gate.pass(proxied, fakeRes()), true);
    assert.equal(proxied.headers.authorization, req.headers.authorization, "the cookie wins over the proxy's credential");
    const firstVisit = fakeRes();
    const noCookie = fakeReq('/docs', { host: 'mytest.preview.localhost:8080', authorization: outer, accept: 'text/html' });
    assert.equal(await gate.pass(noCookie, firstVisit), false);
    assert.equal(firstVisit.statusCode, 302, 'the hand-over, not a 401 for the wrong user');
    const elsewhere = fakeReq('/', { host: 'acme.preview.localhost:8080', cookie, accept: 'text/html' });
    assert.equal(await gate.pass(elsewhere, fakeRes()), false, 'the cookie of one origin does not open another');
    assert.equal(elsewhere.headers.authorization, undefined);
    // The author's view needs the person: the cookie names the account that went through the hand-over.
    assert.equal(gate.accountOf(fakeReq('/_foliwake/view/x', { host: 'mytest.preview.localhost:8080', cookie })), 'acc');
    assert.equal(gate.accountOf(fakeReq('/_foliwake/view/x', { host: 'acme.preview.localhost:8080', cookie })), null, 'origin-bound');
    assert.equal(gate.accountOf(fakeReq('/_foliwake/view/x', { host: 'mytest.preview.localhost:8080' })), null);
  });

  test('a ticket, spent or not, is never accepted as a cookie', async () => {
    const gate = gateFor();
    const access = await accessFor(gate, 'http://mytest.preview.localhost:8080/');
    const ticket = new URL(access.headers.location).searchParams.get('ticket');
    gate.enter(fakeReq(`${PREVIEW_ACCESS_PATH}?ticket=${encodeURIComponent(ticket)}&to=%2F`, { host: 'mytest.preview.localhost:8080' }), fakeRes());
    const req = fakeReq('/', { host: 'mytest.preview.localhost:8080', cookie: `foliwake_preview=${ticket}`, accept: 'text/html' });
    assert.equal(await gate.pass(req, fakeRes()), false);
    assert.equal(req.headers.authorization, undefined);
  });

  /** The Set-Cookie line of a finished hand-over to `to` (served on `host`). */
  async function previewSetCookie(gate, to, host) {
    const ticketUrl = new URL((await accessFor(gate, to)).headers.location);
    const enter = fakeRes();
    gate.enter(fakeReq(`${ticketUrl.pathname}${ticketUrl.search}`, { host }), enter);
    assert.equal(enter.statusCode, 302);
    return enter.headers['set-cookie'];
  }

  test('a cookie of the same name from a sibling host does not hide the real one', async () => {
    const gate = gateFor();
    const host = 'mytest.preview.localhost:8080';
    const own = (await previewSetCookie(gate, `http://${host}/`, host)).split(';')[0];
    for (const cookie of [`foliwake_preview=junk; ${own}`, `${own}; foliwake_preview=junk`]) {
      const req = fakeReq('/', { host, cookie, accept: 'text/html' });
      assert.equal(await gate.pass(req, fakeRes()), true, cookie);
      assert.equal(gate.accountOf(fakeReq('/_foliwake/view/x', { host, cookie })), 'acc', cookie);
    }
  });

  test('on https the cookie is __Host- (Secure, Path=/, no Domain); the plain name, which a sibling can set, is ignored', async () => {
    const gate = gateFor({ scheme: 'https', publicOrigin: 'https://localhost' });
    const host = 'mytest.preview.localhost';
    const line = await previewSetCookie(gate, `https://${host}/`, host);
    assert.match(line, /^__Host-foliwake_preview=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
    const value = line.split(';')[0].split('=').slice(1).join('=');
    const plain = fakeReq('/', { host, cookie: `foliwake_preview=${value}`, accept: 'text/html' });
    assert.equal(await gate.pass(plain, fakeRes()), false, 'only the __Host- name counts on https');
    const prefixed = fakeReq('/', { host, cookie: `__Host-foliwake_preview=${value}`, accept: 'text/html' });
    assert.equal(await gate.pass(prefixed, fakeRes()), true);
  });

  test('only this server\'s preview origins: another port, scheme, credentials or host is refused', async () => {
    for (const to of ['http://mytest.preview.localhost:9443/', 'http://mytest.preview.localhost/', 'https://mytest.preview.localhost:8080/', 'http://u:p@mytest.preview.localhost:8080/', 'http://evil.example:8080/?x=.preview.localhost', 'http://nope.preview.localhost:8080/', 'javascript:alert(1)', '']) {
      const res = await accessFor(gateFor(), to);
      assert.ok(res.statusCode === 404 || res.statusCode === 400, `${to}: ${res.statusCode}`);
    }
  });

  test('access by the routed site\'s organisation: acme\'s author cannot reach victim through a forged branch host', async () => {
    const gate = gateFor({ grant: ACME_ONLY });
    assert.equal((await accessFor(gate, 'http://feature--victim--acme.preview.localhost:8080/')).statusCode, 404, 'no such site');
    assert.equal((await accessFor(gate, 'http://feature--victim--other.preview.localhost:8080/')).statusCode, 403, 'victim belongs to other');
    assert.equal((await accessFor(gate, 'http://acme.preview.localhost:8080/')).statusCode, 302);
  });

  test('refusals: signed out → sign-in; no access → 403; installation authority passes; open redirects', async () => {
    const to = encodeURIComponent('http://mytest.preview.localhost:8080/');
    const out = fakeRes();
    await gateFor({ signedIn: null }).access(fakeReq(`${PREVIEW_ACCESS_PATH}?to=${to}`), out);
    assert.equal(out.statusCode, 302);
    assert.equal(out.headers.location, `http://localhost:8080/auth/sign-in?returnTo=${encodeURIComponent(`${PREVIEW_ACCESS_PATH}?to=${to}`)}`);
    assert.equal((await accessFor(gateFor(), 'http://acme.preview.localhost:8080/')).statusCode, 403, 'no membership in acme');
    assert.equal((await accessFor(gateFor({ grant: { principal: 'a', installation: true, memberships: [] } }), 'http://acme.preview.localhost:8080/')).statusCode, 302, 'installation authority');
    const gate = gateFor();
    const access = await accessFor(gate, 'http://mytest.preview.localhost:8080/');
    const ticket = new URL(access.headers.location).searchParams.get('ticket');
    const enter = fakeRes();
    gate.enter(fakeReq(`${PREVIEW_ACCESS_PATH}?ticket=${encodeURIComponent(ticket)}&to=${encodeURIComponent('//evil.example/')}`, { host: 'mytest.preview.localhost:8080' }), enter);
    assert.equal(enter.headers.location, '/', 'a forged `to` never leaves the preview host');
  });
});

describe('image workflow: what each ref publishes', () => {
  test('main, stable releases (latest), prereleases (no latest), anything else nothing', async () => {
    const workflow = YAML.parse(readFileSync(path.join(REPO, '.github/workflows/docker-image.yml'), 'utf8'));
    const step = workflow.jobs.publish.steps.find((s) => s.id === 'ref');
    const kindOf = (ref) => {
      const out = path.join(tmp, `gh-output-${Math.random()}`);
      writeFileSync(out, '');
      execFileSync('bash', ['-e', '-c', step.run], { env: { PATH: process.env.PATH, REF: ref, REF_NAME: ref.replace(/^refs\/(heads|tags)\//, ''), GITHUB_OUTPUT: out } });
      return /kind=(\w+)/.exec(readFileSync(out, 'utf8'))[1];
    };
    assert.equal(kindOf('refs/heads/main'), 'main');
    assert.equal(kindOf('refs/tags/v1.2.3'), 'release');
    for (const pre of ['refs/tags/v1.2.3-rc.1', 'refs/tags/v1.2.3-beta', 'refs/tags/v1.2.3-0.3.7', 'refs/tags/v1.2.3-x-y.z']) assert.equal(kindOf(pre), 'prerelease', pre);
    for (const other of ['refs/tags/v1.2', 'refs/tags/vfoo', 'refs/tags/v01.2.3', 'refs/heads/feature', 'refs/tags/v1.2.3+meta', 'refs/tags/v1.2.3-rc..1', 'refs/tags/v1.2.3-', 'refs/tags/v1.2.3-rc.', 'refs/tags/v1.2.3-.rc']) assert.equal(kindOf(other), 'none', other);
    const tags = workflow.jobs.publish.steps.find((s) => s.id === 'meta').with.tags;
    assert.match(tags, /type=raw,value=latest,enable=\$\{\{ steps\.ref\.outputs\.kind == 'release' \}\}/);
    assert.equal(workflow.jobs.publish.steps.find((s) => s.id === 'meta').with.flavor, 'latest=false');
  });
});

describe('the integration of the data folder', () => {
  test('no connections file: nothing starts', async () => {
    const { startServerIntegration } = await import('../../dist/server/one-port/integration.js');
    const data = mkdtempSync(path.join(tmp, 'no-connections-'));
    const settings = serverSettings({}, { dataDir: data });
    const configFile = path.join(data, 'x.json');
    assert.equal(await startServerIntegration({ settings, configFile, log: () => {} }), null);
  });
  test('review links: the review host on the public origin\'s port', async () => {
    const { reviewOriginOf } = await import('../../dist/server/one-port/integration.js');
    assert.equal(reviewOriginOf(serverSettings({ FOLIWAKE_PORT: '8090' })), 'http://review.localhost:8090');
    const hosted = { FOLIWAKE_PUBLIC_ORIGIN: 'https://admin.example.com', FOLIWAKE_DOMAIN: 'example.com' };
    assert.equal(reviewOriginOf(serverSettings(hosted)), 'https://review.example.com');
  });
});

describe('the VCL of an own Varnish', () => {
  test('written only with FOLIWAKE_CACHE_VCL_OUTPUT; the backend default is this server', async () => {
    const { vclTargetOf } = await import('../../dist/server/one-port/varnish-vcl.js');
    assert.equal(vclTargetOf({}, 8080), null);
    assert.deepEqual(vclTargetOf({ FOLIWAKE_CACHE_VCL_OUTPUT: '/varnish/default.vcl' }, 8080), {
      output: '/varnish/default.vcl',
      backendHost: '127.0.0.1',
      backendPort: 8080,
    });
    const env = { FOLIWAKE_CACHE_VCL_OUTPUT: '/v.vcl', FOLIWAKE_CACHE_BACKEND: 'foliwake:8080' };
    assert.equal(vclTargetOf(env, 9000).backendHost, 'foliwake');
    assert.throws(() => vclTargetOf({ ...env, FOLIWAKE_CACHE_BACKEND: 'foliwake' }, 9000), /host:port/);
  });
});

describe('the public port of live and preview links (#26)', () => {
  test('the port browsers use: the origin\'s own, else its scheme\'s default', () => {
    assert.equal(publicPortOf('http://localhost:18560'), 18560);
    assert.equal(publicPortOf('http://localhost'), 80);
    assert.equal(publicPortOf('https://foliwake.example.com'), 443);
    const docker = serverSettings({ FOLIWAKE_PORT: '8080', FOLIWAKE_PUBLIC_ORIGIN: 'http://localhost:9000' });
    assert.equal(publicPortOf(docker.publicOrigin), 9000);
  });
});
