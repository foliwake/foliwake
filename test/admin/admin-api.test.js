// The admin server: command, listener, authentication, CSRF/Host/Origin,
// static UI serving, configuration reads and writes — against a REAL
// `foliwake admin` process on temporary configuration files.
import assert from 'node:assert/strict';
import { chmod, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { ROOT, folderSite, request, runAdminCli, signIn, startAdmin, tempProject, writeConfig } from './helpers.js';

const SECURITY = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; img-src 'self' blob:; frame-src blob:; frame-ancestors 'self'",
};

function assertSecurityHeaders(res, label) {
  for (const [name, value] of Object.entries(SECURITY)) assert.equal(res.headers[name], value, `${label}: ${name}`);
  for (const name of Object.keys(res.headers)) assert.ok(!name.startsWith('access-control-'), `${label}: no CORS header (${name})`);
}

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

async function project(config, siteIds) {
  const p = await tempProject(siteIds);
  cleanup.push(() => rm(p.dir, { recursive: true, force: true }));
  if (config) p.bytes = await writeConfig(p.file, config);
  return p;
}

async function admin(file, options) {
  const a = await startAdmin(file, options);
  cleanup.push(() => a.stop());
  return a;
}

describe('foliwake admin: command line', () => {
  test('--config is required; a missing file needs --create', async () => {
    const env = { FOLIWAKE_CONFIG: '' };
    const noConfig = await runAdminCli([], env);
    assert.equal(noConfig.code, 2);
    assert.match(noConfig.stderr, /needs --config <file>/);
    const p = await project(null);
    const missing = await runAdminCli(['--config', p.file, '--port', '0']);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /does not exist\. Start with --create/);
  });

  test('a busy port is an error; the start prints where to sign in, and no secret', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] }, ['alpha']);
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise((resolve) => blocker.close(resolve)));
    const busy = await runAdminCli(['--config', p.file, '--port', String(blocker.address().port)]);
    assert.equal(busy.code, 2);
    assert.match(busy.stderr, /already in use/);

    const a = await admin(p.file);
    assert.match(a.stdout, /Listening on 127\.0\.0\.1:\d+ only\. Sign in by e-mail link at http:\/\/127\.0\.0\.1:\d+\/auth\/sign-in\?returnTo=%2F/);
    assert.doesNotMatch(a.stdout, /#login=|token=/);
  });
});

describe('foliwake admin: authentication, Host, CSRF and headers', () => {
  let a;
  before(async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] }, ['alpha']);
    a = await admin(p.file);
  });

  test('wrong Host → 421 before routing (API and UI); loopback names with the right port are accepted', async () => {
    for (const host of ['evil.example', `evil.example:${a.port}`, '127.0.0.1:1', `127.0.0.1.nip.io:${a.port}`]) {
      for (const p of ['/api/session', '/', '/api/project']) {
        const res = await request(a, { path: p, host });
        assert.equal(res.status, 421, `${host} ${p}`);
        assertSecurityHeaders(res, `421 ${p}`);
      }
    }
    for (const host of [`127.0.0.1:${a.port}`, `localhost:${a.port}`, `[::1]:${a.port}`]) {
      assert.equal((await request(a, { path: '/api/session', host })).status, 200, host);
    }
  });

  test('every /api route except the session routes needs the cookie → 401', async () => {
    for (const [method, p] of [
      ['GET', '/api/project'],
      ['GET', '/api/plugins'],
      ['GET', '/api/cdn-providers'],
      ['GET', '/api/sites/alpha'],
      ['GET', '/api/sites/alpha/status'],
      ['GET', '/api/sites/nope'],
      ['POST', '/api/sites/alpha/checks/storage-access'],
      ['POST', '/api/config/validate'],
      ['POST', '/api/sites'],
      ['PUT', '/api/sites/alpha'],
      ['PUT', '/api/project/shared'],
      ['POST', '/api/logout'],
      ['GET', '/api/unknown'],
    ]) {
      const res = await request(a, { method, path: p, headers: { Origin: a.origin }, body: method === 'GET' ? undefined : {} });
      assert.equal(res.status, 401, `${method} ${p}`);
      assert.equal(res.json.error.code, 'UNAUTHENTICATED');
      assertSecurityHeaders(res, `${method} ${p}`);
    }
    const forged = await request(a, { path: '/api/project', headers: { Cookie: 'foliwake_admin=forged-session-id' } });
    assert.equal(forged.status, 401);
  });

  test('sign-in by account: the e-mail link gives an HttpOnly session; GET /api/session gives the CSRF token, signed out it names the sign-in page', async () => {
    const signedOut = (await request(a, { path: '/api/session' })).json;
    assert.deepEqual(signedOut, { authenticated: false, signIn: '/auth/sign-in?returnTo=%2F' });
    assert.equal((await request(a, { method: 'POST', path: '/api/session', headers: { Origin: a.origin }, body: { token: 'anything' } })).status, 401, 'no token login any more');
    const client = await signIn(a);
    assert.match([].concat(client.login.headers['set-cookie']).join(), /session_token=[^;]+;[^,]*HttpOnly/i);
    assert.ok(client.csrf.length >= 32);
    const session = (await client.get('/api/session')).json;
    assert.equal(session.authenticated, true);
    assert.equal(session.email, 'owner@example.com');
    const page = await request(a, { path: '/auth/sign-in?returnTo=%2F' });
    assert.equal(page.status, 200);
    assert.match(page.text, /Email me a sign-in link/);
  });

  test('an account without installation authority signs in but not to the installation’s routes; a disabled one is refused', async () => {
    const auth = await a.openAuth();
    const author = auth.accounts.store.createAccount({ email: 'author@example.com' });
    auth.accounts.store.setMembership('default', author.id, { role: 'author' });
    const client = await signIn(a, 'author@example.com');
    const session = (await client.get('/api/session')).json;
    assert.deepEqual([session.authenticated, session.installation], [true, false]);
    const refused = await client.get('/api/project');
    assert.equal(refused.status, 403);
    assert.equal(refused.json.error.code, 'INSTALLATION_REQUIRED');
    auth.accounts.store.createAccount({ email: 'outsider@example.com' });
    const outsider = (await (await signIn(a, 'outsider@example.com')).get('/api/session')).json;
    assert.equal(outsider.authenticated, false);
    assert.match(outsider.error, /no organisation/);
    const second = auth.accounts.store.createAccount({ email: 'second-admin@example.com', installationAdmin: true });
    const secondClient = await signIn(a, 'second-admin@example.com');
    assert.equal((await secondClient.get('/api/project')).status, 200);
    auth.accounts.store.disableAccount(second.id);
    assert.equal((await secondClient.get('/api/project')).status, 403);
  });

  test('non-GET needs X-Foliwake-CSRF and the own Origin (or Sec-Fetch-Site: same-origin) → otherwise 403', async () => {
    const client = await signIn(a);
    const p = '/api/config/validate';
    const base = { Cookie: client.cookie };
    const cases = [
      [{ ...base, Origin: a.origin }, 403, 'no CSRF header'],
      [{ ...base, Origin: a.origin, 'X-Foliwake-CSRF': 'wrong' }, 403, 'wrong CSRF'],
      [{ ...base, Origin: 'http://evil.example', 'X-Foliwake-CSRF': client.csrf }, 403, 'foreign Origin'],
      [{ ...base, Origin: `http://localhost:${a.port}`, 'X-Foliwake-CSRF': client.csrf }, 403, 'Origin of another loopback name than the Host'],
      [{ ...base, 'X-Foliwake-CSRF': client.csrf }, 403, 'no Origin, no Sec-Fetch-Site'],
      [{ ...base, 'X-Foliwake-CSRF': client.csrf, 'Sec-Fetch-Site': 'cross-site' }, 403, 'no Origin, cross-site'],
      [{ ...base, 'X-Foliwake-CSRF': client.csrf, 'Sec-Fetch-Site': 'same-origin' }, 200, 'no Origin, same-origin'],
      [{ ...base, Origin: a.origin, 'X-Foliwake-CSRF': client.csrf }, 200, 'own Origin'],
    ];
    for (const [headers, status, label] of cases) {
      const res = await request(a, { method: 'POST', path: p, headers, body: {} });
      assert.equal(res.status, status, label);
    }
    // Another session's CSRF token is not valid for this one.
    const other = await signIn(a);
    const crossed = await request(a, { method: 'POST', path: p, headers: { ...base, Origin: a.origin, 'X-Foliwake-CSRF': other.csrf }, body: {} });
    assert.equal(crossed.status, 403);
    // Bodies must be JSON.
    const form = await request(a, { method: 'POST', path: p, headers: { ...base, Origin: a.origin, 'X-Foliwake-CSRF': client.csrf, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=b' });
    assert.equal(form.status, 415);
  });

  test('logout ends the session; the cookie is cleared', async () => {
    const client = await signIn(a);
    const out = await client.post('/api/logout');
    assert.equal(out.status, 204);
    assert.match([].concat(out.headers['set-cookie']).join(), /session_token=;.*Max-Age=0/i);
    assert.equal((await client.get('/api/project')).status, 401);
    assert.equal((await client.get('/api/session')).json.authenticated, false);
  });

  test('UI: only index.html and files named in the Vite manifest are served, with the security headers', async () => {
    const manifest = JSON.parse(await readFile(path.join(ROOT, 'dist/admin-ui/.vite/manifest.json'), 'utf8'));
    const entry = Object.values(manifest).find((e) => e.isEntry);
    const index = await request(a, { path: '/' });
    assert.equal(index.status, 200);
    assert.match(index.headers['content-type'], /^text\/html/);
    assert.ok(index.text.includes(entry.file), 'index references the hashed entry');
    assert.ok(!/<script>(?!<\/script>)|<script(?![^>]*\bsrc=)[^>]*>[^<]/.test(index.text), 'no inline script');
    assertSecurityHeaders(index, 'index');
    const asset = await request(a, { path: `/${entry.file}` });
    assert.equal(asset.status, 200);
    assert.match(asset.headers['content-type'], /javascript/);
    assertSecurityHeaders(asset, 'asset');
    for (const p of ['/.vite/manifest.json', '/../package.json', '/%2e%2e/package.json', '/assets/', '/admin-ui/index.html', '/favicon.ico']) {
      assert.equal((await request(a, { path: p })).status, 404, p);
    }
    assert.equal((await request(a, { method: 'POST', path: '/', headers: { Origin: a.origin }, body: {} })).status, 405);
  });
});

describe('foliwake admin: configuration reads', () => {
  test('project, site views and per-site problems; unknown site IDs never fall back', async () => {
    const env = { ADMIN_TEST_ACCESS: 'SENTINEL-VALUE-91b2', ADMIN_TEST_SECRET: 'SENTINEL-VALUE-91b2' };
    const p = await project(
      {
        version: 1,
        listeners: { livePort: 18080, previewPort: 18081 },
        sites: [
          folderSite('alpha', { storage: undefined }),
          { ...folderSite('beta'), storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-admin-beta', accessKeyEnv: 'ADMIN_TEST_ACCESS', secretKeyEnv: 'ADMIN_TEST_MISSING' }, previewTokenEnv: 'ADMIN_TEST_SECRET' },
          { ...folderSite('gamma'), liveHosts: ['Not A Host'] },
        ],
      },
      ['alpha', 'beta', 'gamma'],
    );
    // alpha has no storage at all → its own problem; gamma has an invalid host.
    const a = await admin(p.file, { env });
    const client = await signIn(a);
    const view = await client.get('/api/project');
    assert.equal(view.status, 200);
    assert.equal(view.json.configFile, p.file);
    assert.match(view.json.revision, /^sha256:[0-9a-f]{64}$/);
    assert.equal(view.json.exists, true);
    assert.deepEqual(view.json.listeners, { livePort: 18080, previewPort: 18081 });
    assert.deepEqual(view.json.features, { sourceIntegration: true });
    const byId = Object.fromEntries(view.json.sites.map((s) => [s.id, s]));
    assert.match(byId.alpha.problem.message, /"storage" is required/);
    assert.equal(byId.beta.storageTarget, 'http://127.0.0.1:8333/foliwake-test-admin-beta');
    assert.match(byId.gamma.problem.message, /invalid live host/);

    const beta = await client.get('/api/sites/beta');
    assert.equal(beta.status, 200);
    assert.deepEqual(beta.json.credentials.accessKey, { env: 'ADMIN_TEST_ACCESS', status: 'set' });
    assert.deepEqual(beta.json.credentials.secretKey, { env: 'ADMIN_TEST_MISSING', status: 'missing' });
    assert.deepEqual(beta.json.previewToken, { env: 'ADMIN_TEST_SECRET', status: 'set' });
    assert.deepEqual(beta.json.boundFields, ['id', 'storage.endpoint', 'storage.bucket', 'stateDir']);
    assert.equal(beta.json.resolved.codeRoot, path.join(p.dir, 'code-beta'));
    assert.equal(beta.json.binding.status, 'unbound');
    assert.equal(beta.json.sources[0].id, 'content');
    assert.equal(beta.json.sources[0].settings.root, './content-beta');
    const gamma = await client.get('/api/sites/gamma');
    assert.equal(gamma.status, 200, 'a failed-resolution site is 200 with problem');
    assert.ok(gamma.json.problem);
    for (const res of [view, beta, gamma, await client.get('/api/cdn-providers')]) assert.ok(!res.text.includes('SENTINEL-VALUE'), 'no credential value in any response');

    const cdn = (await client.get('/api/cdn-providers')).json;
    assert.equal(cdn.current, 'none');
    assert.equal(cdn.providers.find((x) => x.id === 'local-varnish').inspection.state, 'not-configured');
    const unknown = await client.get('/api/sites/nope');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, 'SITE_UNKNOWN');
    assert.equal((await client.post('/api/sites/nope/checks/repository')).status, 404);
    assert.equal((await client.put('/api/sites/nope', { revision: view.json.revision, site: folderSite('nope') })).status, 404);
  });

  test('content-source functions answer from the foundation (no 501 placeholders); a site with its own `sources` is resolved like a one-folder one', async () => {
    const sourcesSite = { ...folderSite('beta'), sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content-beta' } }] };
    const p = await project({ version: 1, sites: [folderSite('alpha'), sourcesSite] }, ['alpha', 'beta']);
    const a = await admin(p.file);
    const client = await signIn(a);
    const plugins = await client.get('/api/plugins');
    assert.equal(plugins.status, 200);
    // The engine's default registry (foliwake.plugins.json next to package.json) names the first-party connectors.
    assert.deepEqual(plugins.json.plugins.map((x) => [x.id, x.status, x.origin]), [['local-markdown', 'installed', 'bundled'], ['drupal', 'installed', 'shipped'], ['git-markdown', 'installed', 'shipped'], ['google-docs', 'installed', 'shipped'], ['google-drive-markdown', 'installed', 'shipped']]);
    assert.ok(plugins.json.planned.length > 0);
    assert.ok(!plugins.json.planned.some((x) => ['drupal', 'git-markdown', 'google-docs', 'google-drive-markdown'].includes(x.id)), 'a shipped connector is never planned');
    assert.deepEqual(plugins.json.problems, []);
    const check = await client.post('/api/sites/alpha/sources/content/check');
    assert.equal(check.status, 200);
    assert.equal(check.json.ok, true);
    assert.equal((await client.post('/api/sites/nope/sources/content/check')).status, 404);
    const view = await client.get('/api/project');
    const beta = view.json.sites.find((s) => s.id === 'beta');
    assert.equal(beta.problem, undefined);
    assert.equal(beta.storageTarget, 'http://127.0.0.1:8333/foliwake-test-admin-beta');
    const betaView = await client.get('/api/sites/beta');
    assert.deepEqual(betaView.json.raw.sources, sourcesSite.sources, 'raw entry shown as written');
    assert.deepEqual(betaView.json.sources.map((s) => [s.id, s.states.plugin]), [['content', 'installed']]);
  });
});

describe('foliwake admin: configuration writes', () => {
  test('edit one site: only targeted fields change; other entries, key order and unknown top-level layout survive; restart requirements', async () => {
    const config = {
      version: 1,
      listeners: { previewPort: 18081, livePort: 18080 },
      sites: [
        { ...folderSite('alpha'), cache: { purgeTokenEnv: 'ALPHA_PURGE' } },
        { previewBaseHost: 'preview.beta.localhost', id: 'beta', liveHosts: ['beta.localhost'], code: { repository: null, root: './code-beta' }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content-beta' } }], stateDir: './state-beta', storage: { bucket: 'foliwake-test-admin-beta', endpoint: 'http://127.0.0.1:8333' } },
      ],
    };
    const p = await project(config, ['alpha', 'beta']);
    const a = await admin(p.file);
    const client = await signIn(a);
    const { revision } = (await client.get('/api/project')).json;
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const edited = { ...alpha, liveHosts: ['alpha.localhost', 'www.alpha.localhost'], storage: { ...alpha.storage, region: 'eu-west-1' }, code: { ...alpha.code, defaultBranch: 'trunk' } };
    delete edited.cache; // removing an optional key
    const saved = await client.put('/api/sites/alpha', { revision, site: edited });
    assert.equal(saved.status, 200, saved.text);
    const bytes = await readFile(p.file, 'utf8');
    assert.equal(saved.json.revision, `sha256:${(await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')}`);
    const after = JSON.parse(bytes);
    assert.deepEqual(Object.keys(after), ['version', 'listeners', 'sites']);
    assert.deepEqual(Object.keys(after.listeners), ['previewPort', 'livePort'], 'shared key order kept');
    assert.deepEqual(after.sites[1], config.sites[1]);
    assert.deepEqual(Object.keys(after.sites[1]), Object.keys(config.sites[1]), 'other entry key order kept');
    assert.deepEqual(Object.keys(after.sites[1].code), ['repository', 'root']);
    assert.deepEqual(after.sites[0].liveHosts, ['alpha.localhost', 'www.alpha.localhost']);
    assert.equal(after.sites[0].storage.region, 'eu-west-1');
    assert.equal(after.sites[0].code.defaultBranch, 'trunk');
    assert.equal(after.sites[0].cache, undefined);
    assert.deepEqual(Object.keys(after.sites[0]), ['id', 'code', 'sources', 'storage', 'stateDir', 'liveHosts', 'previewBaseHost']);
    assert.ok(bytes.endsWith('}\n') && bytes === `${JSON.stringify(after, null, 2)}\n`);
    const actions = saved.json.restart.map((r) => r.action);
    assert.deepEqual(actions, ['Restart serve', 'Re-run cache:up', 'Next CLI command']);
    assert.ok(saved.json.restart[0].command.includes(`--config ${p.file}`));
    // The CLI loads the result.
    const { loadProjectConfig } = await import('../../dist/sites/config.js');
    const loaded = await loadProjectConfig({ file: p.file });
    assert.deepEqual(loaded.sites.get('alpha').liveHosts, ['alpha.localhost', 'www.alpha.localhost']);
    // No temp file left behind.
    assert.deepEqual((await readdir(p.dir)).filter((n) => n.endsWith('.tmp')), []);
  });

  test('stale revision → 409 CONFIG_CONFLICT with currentRevision (external editor and second tab); nothing written', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha'), folderSite('beta')] }, ['alpha', 'beta']);
    const a = await admin(p.file);
    const client = await signIn(a);
    const { revision } = (await client.get('/api/project')).json;
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    // An external editor changes the other site.
    const external = JSON.parse(await readFile(p.file, 'utf8'));
    external.sites[1].previewBaseHost = 'review.beta.localhost';
    const externalBytes = `${JSON.stringify(external, null, 4)}\n`;
    await writeFile(p.file, externalBytes);
    const stale = await client.put('/api/sites/alpha', { revision, site: { ...alpha, previewBaseHost: 'p2.alpha.localhost' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, 'CONFIG_CONFLICT');
    assert.match(stale.json.error.message, /Reload/);
    assert.equal(stale.json.error.currentRevision, `sha256:${(await import('node:crypto')).createHash('sha256').update(externalBytes).digest('hex')}`);
    assert.equal(await readFile(p.file, 'utf8'), externalBytes, 'external edit preserved byte for byte');
    for (const [method, url, body] of [
      ['put', '/api/project/shared', { revision, listeners: { livePort: 18080 } }],
      ['post', '/api/sites', { revision, site: folderSite('gamma') }],
      ['put', '/api/sites/alpha', { site: alpha }],
    ]) {
      const res = await client[method](url, body);
      assert.ok([409, 400].includes(res.status), `${url}: ${res.status}`);
    }
    // Saving with the current revision works and keeps the external edit.
    const ok = await client.put('/api/sites/alpha', { revision: stale.json.error.currentRevision, site: { ...alpha, previewBaseHost: 'p2.alpha.localhost' } });
    assert.equal(ok.status, 200, ok.text);
    const after = JSON.parse(await readFile(p.file, 'utf8'));
    assert.equal(after.sites[1].previewBaseHost, 'review.beta.localhost');
    assert.equal(after.sites[0].previewBaseHost, 'p2.alpha.localhost');
  });

  test('bound fields → 422 FIELD_BOUND (each one); not-editable keys and invalid candidates → 422 with fields; the file is unchanged', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha'), folderSite('beta')] }, ['alpha', 'beta']);
    const a = await admin(p.file);
    const client = await signIn(a);
    const { revision } = (await client.get('/api/project')).json;
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const before = await readFile(p.file, 'utf8');
    const attempts = {
      id: { ...alpha, id: 'alpha2' },
      'storage.endpoint': { ...alpha, storage: { ...alpha.storage, endpoint: 'http://127.0.0.1:9999' } },
      'storage.bucket': { ...alpha, storage: { ...alpha.storage, bucket: 'foliwake-test-other' } },
      stateDir: { ...alpha, stateDir: './elsewhere' },
    };
    for (const [field, site] of Object.entries(attempts)) {
      const res = await client.put('/api/sites/alpha', { revision, site });
      assert.equal(res.status, 422, field);
      assert.equal(res.json.error.code, 'FIELD_BOUND', field);
      assert.deepEqual(Object.keys(res.json.error.fields), [field]);
    }
    const notEditable = await client.put('/api/sites/alpha', { revision, site: { ...alpha, surprise: true } });
    assert.equal(notEditable.status, 422);
    assert.ok(notEditable.json.error.fields.surprise);
    const duplicate = await client.put('/api/sites/alpha', { revision, site: { ...alpha, liveHosts: ['beta.localhost'] } });
    assert.equal(duplicate.status, 422);
    assert.equal(duplicate.json.error.code, 'CONFIG_INVALID');
    assert.match(duplicate.json.error.fields.liveHosts, /beta\.localhost is assigned to both/);
    const badEnv = await client.put('/api/sites/alpha', { revision, site: { ...alpha, previewTokenEnv: 'not a name' } });
    assert.equal(badEnv.status, 422);
    assert.ok(badEnv.json.error.fields.previewTokenEnv);
    const sources = await client.put('/api/sites/alpha', { revision, site: { ...alpha, sources: [] } });
    assert.equal(sources.status, 422);
    assert.equal(sources.json.error.code, 'SOURCE_REMOVAL_CLI_ONLY');
    // validate reports the same problems without writing.
    const v = await client.post('/api/config/validate', { siteId: 'alpha', site: { ...alpha, stateDir: './x', liveHosts: ['beta.localhost'] } });
    assert.equal(v.json.valid, false);
    assert.ok(v.json.fields.stateDir && v.json.fields.liveHosts);
    const newDup = await client.post('/api/config/validate', { site: { ...folderSite('gamma'), storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-admin-beta' } } });
    assert.equal(newDup.json.valid, false);
    assert.match(newDup.json.fields['storage.bucket'], /same storage target/);
    assert.equal(await readFile(p.file, 'utf8'), before);
  });

  test('a file that uses `sources` (decision B narrowed): every other write works; `sources` and operator settings keep their values and order', async () => {
    const sourcesSite = { ...folderSite('beta'), sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content-beta' }, operator: { allowPrivateHosts: ['cms.internal'] } }] };
    const p = await project({ version: 1, sites: [folderSite('alpha'), sourcesSite] }, ['alpha', 'beta']);
    const a = await admin(p.file);
    const client = await signIn(a);
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const beta = (await client.get('/api/sites/beta')).json.raw;
    for (const [method, url, body] of [
      ['put', '/api/sites/alpha', { site: { ...alpha, previewBaseHost: 'x.alpha.localhost' } }],
      ['put', '/api/sites/beta', { site: { ...beta, liveHosts: ['b2.localhost'] } }],
      ['post', '/api/sites', { site: folderSite('gamma') }],
      ['put', '/api/project/shared', { listeners: { livePort: 18080 } }],
    ]) {
      const revision = (await client.get('/api/project')).json.revision;
      const res = await client[method](url, { revision, ...body });
      assert.ok(res.status === 200 || res.status === 201, `${url} ${res.text}`);
    }
    const file = JSON.parse(await readFile(p.file, 'utf8'));
    assert.deepEqual(file.sites[1].sources, sourcesSite.sources, 'sources incl. operator unchanged');
    assert.deepEqual(file.sites[1].liveHosts, ['b2.localhost']);
    const v = await client.post('/api/config/validate', { siteId: 'alpha', site: alpha });
    assert.equal(v.json.valid, true, JSON.stringify(v.json));
  });

  test('add a site (201, next steps), shared settings (affected sites), mode preserved; --create creates the file', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] }, ['alpha', 'gamma']);
    await chmod(p.file, 0o640);
    const a = await admin(p.file);
    const client = await signIn(a);
    let { revision } = (await client.get('/api/project')).json;
    const gamma = { ...folderSite('gamma'), storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-admin-gamma', accessKeyEnv: 'GAMMA_UNSET_ACCESS', secretKeyEnv: 'GAMMA_UNSET_SECRET' } };
    const created = await client.post('/api/sites', { revision, site: gamma });
    assert.equal(created.status, 201, created.text);
    assert.ok(created.json.nextSteps.some((s) => s === `pnpm foliwake code prepare --config ${p.file} --site gamma --wait`));
    assert.ok(created.json.nextSteps[0].includes('GAMMA_UNSET_ACCESS and GAMMA_UNSET_SECRET'));
    assert.equal((await stat(p.file)).mode & 0o777, 0o640, 'mode preserved');
    revision = created.json.revision;
    const dupe = await client.post('/api/sites', { revision, site: gamma });
    assert.equal(dupe.status, 422);
    const shared = await client.put('/api/project/shared', { revision, listeners: { livePort: 18080, previewPort: 18081 }, cache: { url: 'http://127.0.0.1:18090' } });
    assert.equal(shared.status, 200, shared.text);
    assert.deepEqual(shared.json.affectedSites, ['alpha', 'gamma']);
    assert.deepEqual(shared.json.restart.map((r) => r.action), ['Restart serve', 'Re-run cache:up']);
    const badPort = await client.put('/api/project/shared', { revision: shared.json.revision, listeners: { livePort: 70000 } });
    assert.equal(badPort.status, 422);
    assert.ok(badPort.json.error.fields['listeners.livePort']);
    const after = JSON.parse(await readFile(p.file, 'utf8'));
    assert.deepEqual(after.listeners, { livePort: 18080, previewPort: 18081 });
    assert.deepEqual(after.cache, { url: 'http://127.0.0.1:18090' });
    const cdn = (await client.get('/api/cdn-providers')).json;
    assert.equal(cdn.providers.find((x) => x.id === 'local-varnish').inspection.state, 'configured-not-verified', 'a cache URL is configuration, not a verified connection');
    assert.deepEqual(after.sites.map((s) => s.id), ['alpha', 'gamma']);

    // --create: no file yet; revision null; the first site creates it.
    const q = await project(null, ['first']);
    const b = await admin(q.file, { args: ['--create'] });
    const c2 = await signIn(b);
    const empty = (await c2.get('/api/project')).json;
    assert.equal(empty.exists, false);
    assert.equal(empty.revision, null);
    assert.deepEqual(empty.sites, []);
    const wrongRev = await c2.post('/api/sites', { revision: 'sha256:00', site: folderSite('first') });
    assert.equal(wrongRev.status, 409);
    const first = await c2.post('/api/sites', { revision: null, site: folderSite('first') });
    assert.equal(first.status, 201, first.text);
    const written = JSON.parse(await readFile(q.file, 'utf8'));
    assert.deepEqual(written, { version: 1, sites: [folderSite('first')] });
    const again = await c2.post('/api/sites', { revision: null, site: folderSite('second') });
    assert.equal(again.status, 409, 'the file exists now');
  });

  test('a failing write (read-only directory) leaves the previous file and no temp file; an unparsable file is never replaced', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] }, ['alpha']);
    const a = await admin(p.file);
    const client = await signIn(a);
    const { revision } = (await client.get('/api/project')).json;
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    await chmod(p.dir, 0o555);
    try {
      const res = await client.put('/api/sites/alpha', { revision, site: { ...alpha, previewBaseHost: 'ro.alpha.localhost' } });
      assert.equal(res.status, 500);
      assert.equal(res.json.error.code, 'CONFIG_WRITE_FAILED');
      assert.match(res.json.error.message, /previous file is unchanged/);
    } finally {
      await chmod(p.dir, 0o755);
    }
    assert.equal(await readFile(p.file, 'utf8'), p.bytes);
    assert.deepEqual((await readdir(p.dir)).filter((n) => n.endsWith('.tmp')), []);

    const broken = '{ "version": 1, "sites": [ ';
    await writeFile(p.file, broken);
    const view = (await client.get('/api/project')).json;
    assert.match(view.problems[0], /invalid JSON/);
    const res = await client.put('/api/sites/alpha', { revision: view.revision, site: alpha });
    assert.equal(res.status, 422);
    assert.equal(await readFile(p.file, 'utf8'), broken);
  });

  test('concurrent saves are serialized: exactly one of two writes with the same revision succeeds', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] }, ['alpha']);
    const a = await admin(p.file);
    const client = await signIn(a);
    const { revision } = (await client.get('/api/project')).json;
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const results = await Promise.all(['one', 'two', 'three'].map((n) => client.put('/api/sites/alpha', { revision, site: { ...alpha, previewBaseHost: `${n}.alpha.localhost` } })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
    const winner = results.find((r) => r.status === 200);
    const file = await readFile(p.file);
    assert.equal(winner.json.revision, `sha256:${(await import('node:crypto')).createHash('sha256').update(file).digest('hex')}`);
  });
});

describe('foliwake admin: concurrent writers', () => {
  test('two admin processes on one file: of simultaneous saves with the same revision exactly one wins, every round', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] }, ['alpha']);
    const a = await admin(p.file);
    const b = await admin(p.file);
    const ca = await signIn(a);
    const cb = await signIn(b);
    const { createHash } = await import('node:crypto');
    for (let round = 0; round < 15; round += 1) {
      const { revision } = (await ca.get('/api/project')).json;
      const alpha = (await ca.get('/api/sites/alpha')).json.raw;
      const [ra, rb] = await Promise.all([
        ca.put('/api/sites/alpha', { revision, site: { ...alpha, previewBaseHost: `a${round}.alpha.localhost` } }),
        cb.put('/api/sites/alpha', { revision, site: { ...alpha, previewBaseHost: `b${round}.alpha.localhost` } }),
      ]);
      assert.deepEqual([ra.status, rb.status].sort(), [200, 409], `round ${round}: ${ra.status}/${rb.status}`);
      const winner = ra.status === 200 ? ra : rb;
      const bytes = await readFile(p.file);
      assert.equal(winner.json.revision, `sha256:${createHash('sha256').update(bytes).digest('hex')}`, 'the file is the winner’s write');
      assert.equal(JSON.parse(bytes).sites[0].previewBaseHost, `${ra.status === 200 ? 'a' : 'b'}${round}.alpha.localhost`);
    }
    assert.deepEqual((await readdir(p.dir)).filter((n) => n.endsWith('.tmp') || n.endsWith('.admin-lock')), [], 'no temp or lock file left');
  });

  test('a lock held by a live process → 503 CONFIG_LOCKED, nothing written; a lock left by a dead process is broken', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] }, ['alpha']);
    const a = await admin(p.file, { env: { FOLIWAKE_ADMIN_LOCK_WAIT_MS: '300' } });
    const client = await signIn(a);
    const { revision } = (await client.get('/api/project')).json;
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const { hostname } = await import('node:os');
    const lock = path.join(p.dir, '.foliwake.config.json.admin-lock');
    await writeFile(lock, `${process.pid}\n${hostname()}\nnow\n`); // this test process is alive
    const busy = await client.put('/api/sites/alpha', { revision, site: { ...alpha, previewBaseHost: 'x.alpha.localhost' } });
    assert.equal(busy.status, 503);
    assert.equal(busy.json.error.code, 'CONFIG_LOCKED');
    assert.equal(await readFile(p.file, 'utf8'), p.bytes);
    await writeFile(lock, `999999\n${hostname()}\nlong ago\n`); // no such process
    const ok = await client.put('/api/sites/alpha', { revision, site: { ...alpha, previewBaseHost: 'x.alpha.localhost' } });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual((await readdir(p.dir)).filter((n) => n.endsWith('.admin-lock')), []);
  });

  test('the revision is re-checked right before the rename: an external edit after the snapshot is never overwritten', async () => {
    const { readConfigFile, writeConfigAtomic, serializeConfig } = await import('../../dist/admin/config-file.js');
    const p = await project({ version: 1, sites: [folderSite('alpha')] }, ['alpha']);
    const snapshot = await readConfigFile(p.file);
    const external = `${JSON.stringify({ version: 1, sites: [folderSite('alpha', { previewBaseHost: 'editor.alpha.localhost' })] })}\n`;
    await writeFile(p.file, external); // editor saves after the server read the file
    await assert.rejects(writeConfigAtomic(p.file, serializeConfig({ version: 1, sites: [] }), { expectedRevision: snapshot.revision }), (e) => e.code === 'CONFIG_CONFLICT');
    assert.equal(await readFile(p.file, 'utf8'), external);
    assert.deepEqual((await readdir(p.dir)).filter((n) => n.endsWith('.tmp')), []);
  });
});
