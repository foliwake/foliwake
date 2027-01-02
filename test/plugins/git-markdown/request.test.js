// The connector's use of the draft Git acquisition API: requestRepository() exactly once,
// during create(), by reference to the `token` credential (never its value);
// fail closed with SOURCE_UNSUPPORTED without the engine acquisition; every
// RepositoryFailure's code, retryable and retryAfterMs passed on unchanged;
// op.fetch never used.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PNG, dump, makeOp, open, page, readMedia, readPage, scanAll } from './helpers.js';

const GH = { repository: 'https://github.com/acme/content', branch: 'main' };
const TREE = { 'docs/a.md': page('a1', 'A', '![i](i.png)'), 'docs/i.png': PNG };
const failure = (code, message, retryable, retryAfterMs = null) => Object.assign(new Error(message), { name: 'RepositoryFailure', code, retryable, retryAfterMs });

test('create() requests the repository once, during create(): canonical form, include policy, auth by reference only', async () => {
  const anonymous = await open(TREE, { ...GH, repository: 'https://GitHub.com/acme/content.git/', subfolder: 'docs' });
  assert.equal(anonymous.requests.length, 1);
  assert.deepEqual(anonymous.requests[0], {
    kind: 'git',
    repository: 'https://GitHub.com/acme/content.git/',
    ref: { kind: 'branch', name: 'main' },
    subfolder: 'docs',
    auth: null,
    provider: 'auto',
    include: { extensions: ['.md', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif'], hidden: false },
  });
  assert.equal(anonymous.repo.request().repository, 'https://github.com/acme/content', 'the engine checker accepted it');
  const TOKEN = 'ghp_SECRETVALUE0123456789';
  const withToken = await open(TREE, { ...GH, subfolder: 'docs', provider: 'github' }, { credentials: { token: TOKEN } });
  assert.deepEqual(withToken.requests[0].auth, { credential: 'token' });
  assert.equal(withToken.requests[0].provider, 'github');
  assert.ok(!dump(withToken.requests).includes(TOKEN), 'the token value is never passed');
  // username (Q3): passed ONLY inside auth, and only with a token.
  const named = await open(TREE, { ...GH, username: 'reader-bot' }, { credentials: { token: TOKEN } });
  assert.deepEqual(named.requests[0].auth, { credential: 'token', username: 'reader-bot' });
  assert.equal(named.repo.request().auth.username, 'reader-bot', 'the engine checker accepted it');
  const unnamed = await open(TREE, { ...GH, username: 'reader-bot' });
  assert.equal(unnamed.requests[0].auth, null, 'no token: anonymous, the user name is not sent');
  assert.ok(unnamed.log.lines.some((l) => /"username" is set but no token is configured/.test(l)));
  assert.ok(!('username' in unnamed.requests[0]), 'never a top-level request field');
  // After create(): the engine refuses a request (the connector never makes one).
  assert.throws(() => withToken.repo.requestRepository(withToken.requests[0]), { code: 'SOURCE_UNSUPPORTED' });
  // The binding never names the branch, the provider or a credential.
  const { handle } = await scanAll(withToken.session);
  assert.equal(handle.binding, 'https://github.com/acme/content#docs');
});

test('without the engine acquisition nothing is read: SOURCE_UNSUPPORTED in every operation, op.fetch never called', async () => {
  const old = await open(TREE, GH, { engine: false });
  const op = makeOp();
  const check = await old.session.checkConnection(op);
  assert.equal(check.ok, false);
  assert.equal(check.diagnostics[0].code, 'SOURCE_UNSUPPORTED');
  assert.match(check.diagnostics[0].message, /requestRepository/);
  await assert.rejects(old.session.beginScan({ kind: 'all' }, op), (error) => error.code === 'SOURCE_UNSUPPORTED' && /never connects/.test(error.message));
  // An engine that accepted the request but gives an operation no op.repository.
  const partial = await open(TREE, GH);
  const noAccess = makeOp({ repository: undefined });
  const check2 = await partial.session.checkConnection(noAccess);
  assert.equal(check2.diagnostics[0].code, 'SOURCE_UNSUPPORTED');
  await assert.rejects(partial.session.beginScan({ kind: 'all' }, noAccess), { code: 'SOURCE_UNSUPPORTED' });
  assert.deepEqual([...op.fetchCalls, ...noAccess.fetchCalls], []);
});

test('an engine refusal of the request surfaces from create() with its code', async () => {
  const { createPlugin } = await import('./helpers.js');
  const plugin = createPlugin();
  for (const code of ['SOURCE_UNSUPPORTED', 'SOURCE_CONFIG_INVALID']) {
    const ctx = { sourceId: 's', credentials: {}, logger: { info() {}, warn() {} }, requestRepository: () => { throw Object.assign(new Error(`requestRepository: refused (${code})`), { code }); } };
    await assert.rejects(plugin.create(GH, ctx), { code });
  }
  // Invalid settings never reach the engine.
  let called = 0;
  await assert.rejects(plugin.create({ ...GH, repository: 'http://github.com/a/b' }, { sourceId: 's', credentials: {}, logger: { info() {}, warn() {} }, requestRepository: () => (called += 1) }), { code: 'SOURCE_CONFIG_INVALID' });
  assert.equal(called, 0);
});

test('resolve()/pin() failures pass through unchanged: code, retryable, retryAfterMs (checkConnection and beginScan)', async () => {
  for (const [code, retryable, retryAfterMs] of [['SOURCE_UNAUTHORIZED', false, null], ['SOURCE_RATE_LIMITED', true, 90_000], ['SOURCE_UNAVAILABLE', false, null]]) {
    const r = await open(TREE, GH, { failures: { resolve: { code, message: `simulated ${code}`, retryable, retryAfterMs } } });
    const check = await r.session.checkConnection(makeOp());
    assert.equal(check.ok, false);
    assert.deepEqual([check.diagnostics[0].code, check.diagnostics[0].retryable], [code, retryable]);
    await assert.rejects(r.session.beginScan({ kind: 'all' }, makeOp()), (error) => error.code === code && error.retryable === retryable && error.retryAfterMs === retryAfterMs);
    const p = await open(TREE, GH, { failures: { pin: { code, retryable, retryAfterMs } } });
    assert.equal((await p.session.checkConnection(makeOp())).ok, true, 'resolve() alone succeeds');
    await assert.rejects(p.session.beginScan({ kind: 'all' }, makeOp()), (error) => error.code === code && error.retryable === retryable && error.retryAfterMs === retryAfterMs);
  }
});

test('read() failures in readPage/readMedia become error results with the same code, retryable and retryAfterMs; a failed pin can be retried', async () => {
  let mode = null;
  const access = (base) => ({
    resolve: () => base.resolve(),
    pin: () => (mode === 'pin-once' ? ((mode = null), Promise.reject(failure('SOURCE_UNAVAILABLE', 'simulated transient', true))) : base.pin()),
    entries: () => base.entries(),
    read: (path, max) => {
      if (mode === 'page-rate' && path.endsWith('.md')) return Promise.reject(failure('SOURCE_RATE_LIMITED', 'simulated 429', true, 42_000));
      if (mode === 'media-rate' && path.endsWith('.png')) return Promise.reject(failure('SOURCE_RATE_LIMITED', 'simulated 429', true, 42_000));
      if (mode === 'corrupt') return Promise.reject(failure('SOURCE_UNAVAILABLE', 'stored object corrupt', true));
      return base.read(path, max);
    },
  });
  mode = 'pin-once';
  const { session } = await open({ 'a.md': page('a1', 'A', '![i](i.png)'), 'i.png': PNG }, GH, { access });
  await assert.rejects(session.beginScan({ kind: 'all' }, makeOp()), { code: 'SOURCE_UNAVAILABLE', retryable: true });
  const { handle, items } = await scanAll(session);
  mode = 'page-rate';
  const p = await readPage(session, handle, items[0]);
  assert.equal(p.kind, 'error');
  assert.deepEqual([p.diagnostic.code, p.retryable, p.retryAfterMs, p.diagnostic.retryable], ['SOURCE_RATE_LIMITED', true, 42_000, true]);
  mode = null;
  assert.equal((await readPage(session, handle, items[0])).kind, 'ready');
  mode = 'media-rate';
  const m = await readMedia(session, handle, 'a1', 'i.png');
  assert.deepEqual([m.diagnostic.code, m.retryable, m.retryAfterMs], ['SOURCE_RATE_LIMITED', true, 42_000]);
  assert.equal(m.diagnostic.nativeId, 'a1');
  mode = 'corrupt';
  const c = await readMedia(session, handle, 'a1', 'i.png');
  assert.deepEqual([c.diagnostic.code, c.retryable, c.retryAfterMs], ['SOURCE_UNAVAILABLE', true, null]);
});

test('the connector source has no transport of its own: no process, socket, HTTP, file system or egress use', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const path = (await import('node:path')).default;
  const { PLUGIN_SOURCE } = await import('./helpers.js');
  // The compiled connector (TypeScript sources in src/, built to dist/): what the engine runs.
  const built = path.join(PLUGIN_SOURCE, 'dist');
  const modules = (await readdir(path.join(built, 'lib'))).filter((f) => f.endsWith('.js'));
  const files = ['index.js', ...modules.map((f) => `lib/${f}`)];
  const lib = [
    'art-entry',
    'art-keys',
    'art-manifest',
    'art-scope',
    'art-tree-listing',
    'art-tree',
    'collection-documents',
    'data-files',
    'data-media',
    'descriptor',
    'drive-art',
    'drive-client',
    'drive-download',
    'drive-files',
    'drive-images-settings',
    'drive-images',
    'drive-media',
    'drive-scan',
    'failures',
    'file-problem',
    'fingerprints',
    'folder-index',
    'media-types',
    'observed',
    'paths',
    'plugin',
    'read-media',
    'read-page',
    'repository-url',
    'safe-names',
    'scan-types',
    'session-tools',
    'session',
    'settings',
    'table-files',
  ];
  assert.deepEqual(files.sort(), ['index.js', ...lib.map((name) => `lib/${name}.js`)]);
  for (const file of files) {
    const source = await readFile(path.join(built, file), 'utf8');
    const code = source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const forbidden of [/child_process/, /node:net\b/, /node:tls\b/, /node:https?\b/, /node:fs/, /\bfetch\s*\(/, /\bspawn\b/, /\bexec(File)?\b/, /requestEgress/, /\.egress\b/, /scanDir/, /scratchDir/, /process\.env/]) {
      assert.doesNotMatch(code, forbidden, `${file}: ${forbidden}`);
    }
    const imports = [...code.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    const local = ['./lib/plugin.js', ...lib.map((name) => `./${name}.js`)];
    // node:path: posix path arithmetic for art key media names (no file system).
    const allowed = ['node:crypto', 'node:path', 'foliwake/plugin-helpers', ...local];
    for (const spec of imports) assert.ok(allowed.includes(spec), `${file} imports ${spec}`);
    // driveImages: the Google code (approved op.fetch only) is loaded lazily, and only these modules.
    const dynamic = [...code.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    const google = ['@foliwake/google-docs/auth', '@foliwake/google-docs/drive', '@foliwake/google-docs/secrets'];
    for (const spec of dynamic) assert.ok(google.includes(spec), `${file} loads ${spec}`);
  }
});
