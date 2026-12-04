// Content-source integration: the admin API on top of the content-source
// foundation, against a REAL `foliwake admin` process with plugins installed
// as packages through foliwake.plugins.json (the foundation's community
// fixture plus test/admin/fixtures: a Git plugin and a hanging plugin).
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { loadProjectConfig } from '../../dist/sites/config.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { NO_PUBLISHED, registryOf, writeFixturePages } from '../sources/helpers.js';
import { installAdminPlugins, folderSite, signIn, sourcesSite, startAdmin, tempProject, writeConfig } from './helpers.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

const SECRET = 'SENTINEL-TOKEN-7d1c';

/**
 * alpha: local Markdown (`=/`, `/lessons`) + the community fixture `guides`
 *        (`/guides`, operator settings) + a Git source `repo` (`/code`).
 * beta:  local Markdown (`=/`) + `wiki` of a plugin that is not installed (enabled).
 * gamma: one local folder (`/`).
 */
async function setup({ timeoutMs } = {}) {
  const p = await tempProject(['alpha', 'beta', 'gamma']);
  cleanup.push(() => rm(p.dir, { recursive: true, force: true }));
  const registry = await installAdminPlugins(p.dir, { missing: true });
  await writeFixturePages(path.join(p.dir, 'upstream'), { revision: 'r1', token: SECRET, items: [{ nativeId: 'doc:intro', path: '/guides/intro', title: 'Intro', body: 'Hello.' }] });
  const config = {
    version: 1,
    sites: [
      sourcesSite('alpha', [
        { id: 'content', plugin: 'local-markdown', owns: ['=/', '/lessons'], settings: { root: './content-alpha' } },
        { id: 'guides', plugin: 'fixture-pages', displayName: 'Guides', owns: ['/guides'], settings: { file: './upstream/pages.json' }, credentials: { token: 'FIX_TOKEN' }, operator: { allowPrivateHosts: ['cms.internal'], httpsPorts: [8443] } },
        { id: 'repo', plugin: 'fixture-git', owns: ['/repo'], settings: { repository: 'https://git.example.com/site.git' } },
      ]),
      sourcesSite('beta', [
        { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content-beta' } },
        { id: 'wiki', plugin: 'not-installed', owns: ['/wiki'], settings: { space: 'x' } },
      ]),
      folderSite('gamma'),
    ],
  };
  const bytes = await writeConfig(p.file, config);
  const env = { FOLIWAKE_PLUGINS: registry, FIX_TOKEN: SECRET, ...(timeoutMs ? { FOLIWAKE_ADMIN_CHECK_TIMEOUT_MS: String(timeoutMs) } : {}) };
  const admin = await startAdmin(p.file, { env });
  cleanup.push(() => admin.stop());
  const client = await signIn(admin);
  return { ...p, registry, config, bytes, env, admin, client };
}

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const revisionOf = async (client) => (await client.get('/api/project')).json.revision;

describe('admin: plugin registry and source views (integration)', () => {
  test('GET /api/plugins: installed descriptors, unavailable packages, planned catalog and registry problems ({plugins, planned, problems})', async () => {
    const { client } = await setup();
    const project = await client.get('/api/project');
    assert.deepEqual(project.json.features, { sourceIntegration: true });
    const res = await client.get('/api/plugins');
    assert.equal(res.status, 200);
    const byId = Object.fromEntries(res.json.plugins.map((p) => [p.id, p]));
    assert.equal(byId['local-markdown'].status, 'installed');
    assert.equal(byId['local-markdown'].bundled, true);
    const pages = byId['fixture-pages'];
    assert.equal(pages.status, 'installed');
    assert.equal(pages.package, '@fixture/foliwake-fixture-pages');
    assert.equal(pages.packageVersion, '1.2.3', 'version from package.json');
    assert.equal(pages.apiVersion, 1);
    assert.equal(pages.configSchema.properties.file.kind, 'server-path');
    assert.deepEqual(pages.credentialSchema.map((f) => [f.name, f.required]), [['token', true]]);
    assert.equal(pages.capabilities.readMode, 'immutable-revision');
    assert.equal(byId['fixture-git'].status, 'installed');
    const missing = byId['@fixture/not-installed'];
    assert.equal(missing.status, 'unavailable', 'never "incompatible" (Q4)');
    assert.match(missing.reason, /cannot be resolved/);
    assert.equal(missing.configSchema, undefined);
    assert.ok(res.json.planned.some((p) => p.id === 'notion' && p.status === 'planned' && p.reason));
    // A shipped connector the explicit registry does not select: disabled by configuration, with the fix.
    assert.deepEqual([byId['google-docs'].status, byId['google-docs'].origin], ['disabled', 'shipped']);
    assert.match(byId['google-docs'].reason, /not selected in .*\{"shipped": "google-docs"\}/);
    assert.ok(!res.json.planned.some((p) => p.id === 'google-docs'));
    assert.equal(missing.origin, 'package');
    assert.equal(res.json.problems.length, 1);
    assert.match(res.json.problems[0], /^SOURCE_PLUGIN_UNAVAILABLE: .*not-installed/);
  });

  test('site view: per-source plugin / config / check / sync states, operator settings read-only, credentials by name; an unavailable plugin is a site diagnostic, not a site problem', async () => {
    const { client } = await setup();
    const sites = (await client.get('/api/project')).json.sites;
    assert.ok(sites.every((s) => !s.problem), 'no site is blocked by an unavailable plugin');
    const alpha = await client.get('/api/sites/alpha');
    assert.equal(alpha.status, 200);
    assert.ok(!alpha.text.includes(SECRET), 'no credential value');
    const guides = alpha.json.sources.find((s) => s.id === 'guides');
    assert.deepEqual(guides.owns, ['/guides']);
    assert.equal(guides.mode, 'snapshot');
    assert.deepEqual(guides.credentials, { token: { env: 'FIX_TOKEN', status: 'set' } });
    assert.deepEqual(guides.operator, { allowPrivateHosts: ['cms.internal'], httpsPorts: [8443] });
    assert.equal(guides.states.plugin, 'installed');
    assert.match(guides.states.config.revision, /^sha256:[0-9a-f]{64}$/);
    assert.equal(guides.states.check, 'never');
    assert.equal(guides.states.sync, 'never');
    const content = alpha.json.sources.find((s) => s.id === 'content');
    assert.equal(content.mode, 'working-folder');
    assert.deepEqual(content.owns, ['=/', '/lessons']);
    assert.equal(alpha.json.resolved.sources.content, path.join(path.dirname(alpha.json.resolved.stateDir), 'content-alpha'));
    assert.deepEqual(alpha.json.diagnostics, []);
    assert.deepEqual(alpha.json.identity.ledger, { observed: 0, bound: 0, published: 0 });

    const beta = (await client.get('/api/sites/beta')).json;
    const wiki = beta.sources.find((s) => s.id === 'wiki');
    assert.equal(wiki.states.plugin, 'unavailable');
    assert.match(wiki.states.pluginReason, /not-installed/);
    assert.equal(beta.problem, undefined);
    assert.deepEqual(beta.diagnostics.map((d) => [d.code, d.source, d.severity]), [['SOURCE_PLUGIN_UNAVAILABLE', 'wiki', 'error']]);
    assert.match(beta.diagnostics[0].message, /Delivery and the other sources are not affected/);

    const gamma = (await client.get('/api/sites/gamma')).json;
    assert.deepEqual(gamma.sources.map((s) => [s.id, s.owns, s.states.plugin]), [['content', ['/'], 'installed']]);
  });

  test('sync and identity state come from the foundation (read-only): selected snapshot, a rejected sync, SOURCE_IDENTITY_UNVERIFIED, bound sources', async () => {
    const { client, file, env, registry, dir } = await setup();
    const project = await loadProjectConfig({ file, env });
    const site = project.sites.get('alpha');
    const reg = await registryOf(registry);
    const synced = await syncSource(site, 'guides', { registry: reg, env, publishedPages: NO_PUBLISHED });
    assert.equal(synced.accepted, true, synced.message);
    let guides = (await client.get('/api/sites/alpha')).json.sources.find((s) => s.id === 'guides');
    assert.equal(guides.states.sync.snapshot, synced.snapshot);
    assert.equal(guides.states.sync.items, 1);
    assert.equal(guides.states.sync.current, true);
    let view = (await client.get('/api/sites/alpha')).json;
    assert.deepEqual(view.identity.boundSources, [{ source: 'guides', plugin: 'fixture-pages', pages: 1 }]);
    assert.equal(view.identity.ledger.bound, 1);

    // A sync whose store read is not verified fails with the foundation's identity code: a site-level diagnostic.
    await writeFixturePages(path.join(dir, 'upstream'), { revision: 'r2', token: SECRET, items: [{ nativeId: 'doc:intro', path: '/guides/intro', title: 'Intro', body: 'Hello.' }, { nativeId: 'doc:new', path: '/guides/new', title: 'New', body: 'New.' }] });
    const unverified = await syncSource(site, 'guides', { registry: reg, env, publishedPages: async () => null });
    assert.equal(unverified.accepted, false);
    assert.equal(unverified.code, 'SOURCE_IDENTITY_UNVERIFIED');
    view = (await client.get('/api/sites/alpha')).json;
    guides = view.sources.find((s) => s.id === 'guides');
    assert.equal(guides.states.sync.failed, true);
    assert.match(guides.states.sync.reason, /SOURCE_IDENTITY_UNVERIFIED/);
    assert.match(guides.states.sync.reason, new RegExp(`snapshot ${synced.snapshot} stays selected`));
    const diagnostic = view.diagnostics.find((d) => d.code === 'SOURCE_IDENTITY_UNVERIFIED');
    assert.ok(diagnostic, JSON.stringify(view.diagnostics));
    assert.equal(diagnostic.source, 'guides');
    assert.match(diagnostic.message, /Delivery is not affected/);
    // Reading never wrote: the file and the selection are unchanged by the views.
    assert.equal((await client.get('/api/sites/alpha')).json.sources.find((s) => s.id === 'guides').states.sync.failed, true);

    // Bound source: renaming/removing it or changing its plugin is refused with the foundation's codes.
    const raw = (await client.get('/api/sites/alpha')).json.raw;
    const before = await readFile(file, 'utf8');
    const renamed = structuredClone(raw);
    renamed.sources[1].id = 'guides2';
    let res = await client.put('/api/sites/alpha', { revision: await revisionOf(client), site: renamed });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'SOURCE_BOUND_ID_REMOVED');
    const replugged = structuredClone(raw);
    replugged.sources[1].plugin = 'fixture-failing';
    replugged.sources[1].settings = { mode: 'ok' };
    delete replugged.sources[1].credentials;
    res = await client.put('/api/sites/alpha', { revision: await revisionOf(client), site: replugged });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'SOURCE_BOUND_PLUGIN_CHANGED');
    assert.ok(res.json.error.fields['sources.guides.plugin']);
    assert.equal(await readFile(file, 'utf8'), before, 'nothing written');
    // Changing the display name of a bound source stays possible.
    const relabelled = structuredClone(raw);
    relabelled.sources[1].displayName = 'Guides (renamed label)';
    res = await client.put('/api/sites/alpha', { revision: await revisionOf(client), site: relabelled });
    assert.equal(res.status, 200, res.text);
  });
});

describe('admin: editing sources (decision B narrowed, Q2)', () => {
  test('edit a source: the same loader validates; operator settings are kept byte-for-byte; other sites (incl. an unavailable plugin) never block', async () => {
    const { client, file, config } = await setup();
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const edited = structuredClone(alpha);
    delete edited.sources[1].operator; // the UI never sends it
    edited.sources[1].settings.pageSize = 5;
    edited.sources[1].owns = ['/guides', '=/faq'];
    let res = await client.put('/api/sites/alpha', { revision: await revisionOf(client), site: edited });
    assert.equal(res.status, 200, res.text);
    let file1 = await readJson(file);
    const guides = file1.sites[0].sources[1];
    assert.deepEqual(Object.keys(guides), ['id', 'plugin', 'displayName', 'owns', 'settings', 'credentials', 'operator'], 'key order kept');
    assert.deepEqual(guides.operator, config.sites[0].sources[1].operator, 'operator unchanged');
    assert.deepEqual(guides.settings, { file: './upstream/pages.json', pageSize: 5 });
    assert.deepEqual(file1.sites[1], config.sites[1], 'beta untouched (its unavailable plugin stays)');

    // A healthy edit of a site whose own unchanged source has an unavailable plugin is not blocked.
    const beta = (await client.get('/api/sites/beta')).json.raw;
    res = await client.put('/api/sites/beta', { revision: await revisionOf(client), site: { ...beta, liveHosts: ['beta2.localhost'] } });
    assert.equal(res.status, 200, res.text);
    // Disabling that source is possible (the foundation accepts a disabled source of an unavailable plugin).
    const disable = structuredClone({ ...beta, liveHosts: ['beta2.localhost'] });
    disable.sources[1].enabled = false;
    res = await client.put('/api/sites/beta', { revision: await revisionOf(client), site: disable });
    assert.equal(res.status, 200, res.text);
    file1 = await readJson(file);
    assert.equal(file1.sites[1].sources[1].enabled, false);
    // Re-enabling it (a change of that source) is refused: 422 SOURCE_PLUGIN_UNAVAILABLE.
    const enable = structuredClone(disable);
    enable.sources[1].enabled = true;
    res = await client.put('/api/sites/beta', { revision: await revisionOf(client), site: enable });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'SOURCE_PLUGIN_UNAVAILABLE');
    assert.ok(res.json.error.fields['sources.wiki.plugin']);
    // Shared settings save although beta names an uninstalled plugin.
    res = await client.put('/api/project/shared', { revision: await revisionOf(client), listeners: { livePort: 18380 } });
    assert.equal(res.status, 200, res.text);
  });

  test('refusals: operator-only (422 SOURCE_OPERATOR_ONLY), planned / unregistered plugins (422 SOURCE_PLUGIN_UNAVAILABLE), removal CLI-only; nothing written', async () => {
    const { client, file } = await setup();
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const gamma = (await client.get('/api/sites/gamma')).json.raw;
    const revision = await revisionOf(client);
    const before = await readFile(file, 'utf8');
    const cases = [
      ['operator change', (s) => (s.sources[1].operator = { allowPrivateHosts: ['evil.internal'] }), 'SOURCE_OPERATOR_ONLY', 'sources.guides.operator'],
      ['operator on a new source', (s) => s.sources.push({ id: 'more', plugin: 'local-markdown', owns: ['/more'], settings: { root: './more' }, operator: { allowPrivateHosts: ['x'] } }), 'SOURCE_OPERATOR_ONLY', 'sources.more.operator'],
      ['planned plugin', (s) => s.sources.push({ id: 'docs', plugin: 'google-docs', owns: ['/docs'], enabled: false }), 'SOURCE_PLUGIN_UNAVAILABLE', 'sources.docs.plugin'],
      ['unregistered plugin', (s) => s.sources.push({ id: 'cms', plugin: 'acme-cms', owns: ['/cms'] }), 'SOURCE_PLUGIN_UNAVAILABLE', 'sources.cms.plugin'],
      ['removal', (s) => s.sources.splice(2, 1), 'SOURCE_REMOVAL_CLI_ONLY', 'sources.repo'],
      ['rename of an unbound source', (s) => (s.sources[2].id = 'repo2'), 'SOURCE_REMOVAL_CLI_ONLY', 'sources.repo'],
    ];
    for (const [label, change, code, field] of cases) {
      const site = structuredClone(alpha);
      change(site);
      const res = await client.put('/api/sites/alpha', { revision, site });
      assert.equal(res.status, 422, `${label}: ${res.text}`);
      assert.equal(res.json.error.code, code, label);
      assert.ok(res.json.error.fields[field], `${label}: ${JSON.stringify(res.json.error.fields)}`);
    }
    assert.equal(await readFile(file, 'utf8'), before, 'nothing written');
  });

  // In plain words at the field: which source already owns the paths, without the code.
  const OVERLAP_TEXT = /^Source "[a-z-]+" already owns \/lessons\. Paths of different sources must not overlap\.$/;
  test('field errors come from the same loader and plugin (no second schema): owns overlap, env names, plugin validateConfig, unknown keys', async () => {
    const { client, file } = await setup();
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const revision = await revisionOf(client);
    const before = await readFile(file, 'utf8');
    const cases = [
      [(s) => (s.sources[1].owns = ['/lessons/x']), 'CONFIG_INVALID', 'sources.guides.owns', OVERLAP_TEXT],
      [(s) => (s.sources[1].owns = ['/Bad Path']), 'CONFIG_INVALID', 'sources.guides.owns', /normalized page path/],
      [(s) => (s.sources[1].credentials = { token: 'not a name' }), 'CONFIG_INVALID', 'sources.guides.credentials.token', /environment variable name/],
      [(s) => (s.sources[1].settings.surprise = 1), 'SOURCE_CONFIG_INVALID', 'sources.guides.settings', /surprise/],
      [(s) => (s.sources[1].settings.pageSize = 60), 'SOURCE_CONFIG_INVALID', 'sources.guides.settings.pageSize', /FIXTURE_PAGE_SIZE/],
      [(s) => (s.sources[1].credentials = {}), 'SOURCE_CONFIG_INVALID', 'sources.guides.credentials.token', /required/],
      [(s) => (s.sources[1].extra = true), 'CONFIG_INVALID', 'sources.guides.extra', /unknown key/],
    ];
    for (const [change, code, field, message] of cases) {
      const site = structuredClone(alpha);
      delete site.sources[1].operator;
      change(site);
      const res = await client.put('/api/sites/alpha', { revision, site });
      assert.equal(res.status, 422, res.text);
      assert.equal(res.json.error.code, code, res.text);
      assert.match(res.json.error.fields[field] ?? '', message, `${field}: ${JSON.stringify(res.json.error)}`);
      const v = await client.post('/api/config/validate', { siteId: 'alpha', site });
      assert.equal(v.json.valid, false);
      assert.match(v.json.fields[field] ?? '', message, `validate ${field}`);
    }
    assert.equal(await readFile(file, 'utf8'), before);
  });

  test('a genuinely invalid entry of another site still blocks (whole-file validity) and is named precisely', async () => {
    const { client, file, config } = await setup();
    const broken = structuredClone(config);
    broken.sites[1].sources[1].owns = ['/'];
    await writeConfig(file, broken);
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    const res = await client.put('/api/sites/alpha', { revision: await revisionOf(client), site: { ...alpha, previewBaseHost: 'p2.alpha.localhost' } });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'CONFIG_INVALID');
    assert.match(res.json.error.problems.join('\n'), /sites\[1\] \(beta\): SOURCE_OWNERSHIP_OVERLAP: sources "content" \(=\/\) and "wiki" \(\/\)/);
    const beta = (await client.get('/api/project')).json.sites.find((s) => s.id === 'beta');
    assert.equal(beta.problem.code, 'CONFIG_INVALID');
  });

  test('add a site with sources (201); a new source of an installed community plugin; validate first', async () => {
    const { client, file, dir } = await setup();
    await mkdir(path.join(dir, 'content-delta'), { recursive: true });
    const site = sourcesSite('delta', [
      { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content-delta' } },
      { id: 'news', plugin: 'fixture-pages', owns: ['/news'], settings: { file: './upstream/pages.json', pageSize: 3 }, credentials: { token: 'FIX_TOKEN' } },
    ]);
    const v = await client.post('/api/config/validate', { site });
    assert.equal(v.json.valid, true, JSON.stringify(v.json));
    const res = await client.post('/api/sites', { revision: await revisionOf(client), site });
    assert.equal(res.status, 201, res.text);
    assert.deepEqual((await readJson(file)).sites[3].sources, site.sources);
    const view = (await client.get('/api/sites/delta')).json;
    assert.deepEqual(view.sources.map((s) => [s.id, s.states.plugin]), [['content', 'installed'], ['news', 'installed']]);
    const planned = await client.post('/api/sites', { revision: await revisionOf(client), site: sourcesSite('eps', [{ id: 'content', plugin: 'notion', owns: ['/'] }], { liveHosts: ['eps.localhost'] }) });
    assert.equal(planned.status, 422);
    assert.equal(planned.json.error.code, 'SOURCE_PLUGIN_UNAVAILABLE');
  });
});

describe('admin: source connection checks', () => {
  test('a check runs the plugin (bounded), is labelled with the configDigest, is remembered and becomes stale after a change; failures and unknown sources', async () => {
    const { client, dir } = await setup();
    const alpha = (await client.get('/api/sites/alpha')).json;
    const digest = alpha.sources.find((s) => s.id === 'guides').states.config.revision;
    const [one, two] = await Promise.all([client.post('/api/sites/alpha/sources/guides/check'), client.post('/api/sites/alpha/sources/guides/check')]);
    assert.equal(one.status, 200, one.text);
    assert.equal(one.json.ok, true);
    assert.equal(one.json.revision, digest, 'Q7: revision = configDigest');
    assert.equal(one.json.target, 'pages.json');
    assert.equal(one.json.upstreamRevision, 'r1');
    assert.equal(one.json.checkedAt, two.json.checkedAt, 'identical concurrent checks are coalesced');
    assert.ok(!one.text.includes(SECRET));
    let guides = (await client.get('/api/sites/alpha')).json.sources.find((s) => s.id === 'guides');
    assert.equal(guides.states.check.ok, true);
    assert.equal(guides.states.check.configRevision, digest);
    assert.equal(guides.states.sync, 'never', 'a passed check is not a sync');

    // A settings change → a new config digest → the remembered check is stale.
    const raw = structuredClone(alpha.raw);
    delete raw.sources[1].operator;
    raw.sources[1].settings.pageSize = 4;
    assert.equal((await client.put('/api/sites/alpha', { revision: await revisionOf(client), site: raw })).status, 200);
    guides = (await client.get('/api/sites/alpha')).json.sources.find((s) => s.id === 'guides');
    assert.notEqual(guides.states.config.revision, digest);
    assert.equal(guides.states.check.configRevision, digest);

    // Upstream refuses the token → a failed check with the plugin's code, never a success.
    await writeFixturePages(path.join(dir, 'upstream'), { revision: 'r1', token: 'other', items: [] });
    const refused = await client.post('/api/sites/alpha/sources/guides/check');
    assert.equal(refused.json.ok, false);
    assert.equal(refused.json.code, 'SOURCE_UNAUTHORIZED');

    const local = await client.post('/api/sites/alpha/sources/content/check');
    assert.equal(local.json.ok, true, 'local Markdown folder');
    const unavailable = await client.post('/api/sites/beta/sources/wiki/check');
    assert.equal(unavailable.status, 422);
    assert.equal(unavailable.json.error.code, 'SOURCE_PLUGIN_UNAVAILABLE');
    assert.equal((await client.post('/api/sites/alpha/sources/nope/check')).json.error.code, 'SOURCE_UNKNOWN');
    assert.equal((await client.post('/api/sites/nope/sources/guides/check')).status, 404);
  });

  test('a Git source: SOURCE_UNSUPPORTED on every platform, the Git transport is not in this build (shown as not supported, never as success)', async () => {
    const { client } = await setup();
    const res = await client.post('/api/sites/alpha/sources/repo/check');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'SOURCE_UNSUPPORTED');
    assert.match(res.json.message, /^Not supported on this server \(SOURCE_UNSUPPORTED\): .*Git sources are not available in this build.* Nothing was fetched; this is not a successful check\.$/s);
    const repo = (await client.get('/api/sites/alpha')).json.sources.find((s) => s.id === 'repo');
    assert.equal(repo.states.check.ok, false);
    assert.equal(repo.states.check.code, 'SOURCE_UNSUPPORTED');
  });

  test('a check that does not answer is aborted at the timeout (the plugin sees the abort) and reported as failed', async () => {
    const { client, file, dir } = await setup({ timeoutMs: 1500 });
    const config = await readJson(file);
    const marker = path.join(dir, 'hang-marker.txt');
    config.sites[2] = { ...config.sites[2] };
    const alpha = config.sites[0];
    alpha.sources.push({ id: 'slow', plugin: 'fixture-hang', owns: ['/slow'], settings: { marker: './hang-marker.txt' } });
    await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
    const started = Date.now();
    const res = await client.post('/api/sites/alpha/sources/slow/check');
    const took = Date.now() - started;
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, false);
    assert.ok(took < 1500 + 5000, `bounded (${took} ms)`);
    assert.match(await readFile(marker, 'utf8'), /^aborted /, 'the plugin operation was aborted, not abandoned');
  });
});
