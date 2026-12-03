// Site `sources` configuration: plugin IDs,
// ownership, settings and credentials checks; `contentRoot` is refused.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ConfigError, loadProjectConfig } from '../../dist/sites/config.js';
import { checkSourcesWithRegistry, overlaps, ownsPath, parseOwnership, resolvePluginSource } from '../../dist/sources/config.js';
import { installPlugins, registryOf, removeDir, tempDir } from './helpers.js';

let dir;
let pluginsFile;
let registry;
before(async () => {
  dir = await tempDir('sources-config');
  pluginsFile = await installPlugins(dir);
  registry = await registryOf(pluginsFile);
});
after(() => removeDir(dir));

const site = (id, overrides = {}) => ({
  id,
  code: { root: `./${id}-frontend`, repository: null },
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-${id}` },
  stateDir: `./state/${id}`,
  liveHosts: [`${id}.localhost`],
  previewBaseHost: `preview.${id}.localhost`,
  ...overrides,
});
const withSources = (sources, extra = {}) => ({ version: 1, sites: [{ ...site('a', extra), sources }] });
const env = () => ({ FOLIWAKE_PLUGINS: pluginsFile });

async function load(config) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(file, JSON.stringify(config));
  return loadProjectConfig({ file, env: env() });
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

test('"contentRoot" is a configuration error that names the `sources` entry to write instead', async () => {
  const problems = await problemsOf({ version: 1, sites: [site('a', { contentRoot: './a-content' })] });
  assert.match(problems, /"contentRoot" is not supported; name the folder as a source instead: "sources": \[\{"id": "content", "plugin": "local-markdown"/);
  assert.doesNotMatch(problems, /unknown key "contentRoot"/);
  assert.match(await problemsOf({ version: 1, sites: [site('a')] }), /"sources" is required/);
});

test('one local-markdown source in `sources` keeps Site.contentRoot = its folder; several sources do not', async () => {
  const single = (await load(withSources([{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './a-content' } }]))).sites.get('a');
  assert.equal(single.contentRoot, path.join(dir, 'a-content'));
  const two = (await load(withSources([
    { id: 'content', plugin: 'local-markdown', owns: ['=/', '/questions', '/help/'], settings: { root: './a-content' } },
    { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './guides' }, displayName: 'Guides folder', enabled: true },
    { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './docs/pages.json', pageSize: 5 }, credentials: { token: 'DOCS_TOKEN' } },
  ]))).sites.get('a');
  assert.equal(two.contentRoot, path.join(dir, 'state', 'a', 'sources'));
  assert.deepEqual(two.sources.map((s) => [s.id, s.owns]), [['content', ['=/', '/questions', '/help']], ['guides', ['/guides']], ['docs', ['/docs']]]);
  assert.equal(two.sources[1].displayName, 'Guides folder');
  assert.equal(two.sources[2].settings.file, './docs/pages.json', 'loading never imports a plugin: settings stay as written');
  const docs = resolvePluginSource(two.sources[2], registry);
  assert.equal(docs.ok, true);
  assert.equal(docs.settings.file, path.join(dir, 'docs', 'pages.json'), 'server-path resolved against the configuration directory');
  assert.equal(two.sources[0].primary, true);
  assert.equal(two.sources[1].primary, false);
  assert.deepEqual(two.sources[2].credentials, { token: 'DOCS_TOKEN' });
  assert.ok(!JSON.stringify(two.sources).includes('secret'));
});

test('contentRoot beside sources, unknown keys, ids and duplicates are refused', async () => {
  const both = withSources([{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './a' } }], { contentRoot: './a' });
  assert.match(await problemsOf(both), /"contentRoot" is not supported/);
  assert.match(await problemsOf(withSources([])), /"sources" must be a non-empty list/);
  assert.match(await problemsOf(withSources([{ id: 'Bad', plugin: 'local-markdown', owns: ['/'], settings: { root: './a' } }])), /"id" must match/);
  assert.match(await problemsOf(withSources([{ id: 'a', plugin: 'local-markdown', owns: ['/'], settings: { root: './a' }, adapter: 'x' }])), /unknown key "adapter"/);
  assert.match(await problemsOf(withSources([{ id: 'a', plugin: 'local-markdown', owns: ['/x'], settings: { root: './a' } }, { id: 'a', plugin: 'local-markdown', owns: ['/y'], settings: { root: './b' } }])), /source id "a" is used twice/);
  assert.match(await problemsOf(withSources([{ id: 'a', plugin: 'local-markdown', owns: ['/'], settings: { root: './a', depth: 2 } }])), /unknown setting "depth"/);
  assert.match(await problemsOf(withSources([{ id: 'a', plugin: 'local-markdown', owns: ['/'], settings: {} }])), /"root" is required/);
  const big = (await load(withSources([{ id: 'a', plugin: 'fixture-pages', owns: ['/'], settings: { file: './p.json', pageSize: 80 }, credentials: { token: 'T' } }]))).sites.get('a');
  const refused = resolvePluginSource(big.sources[0], registry);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /FIXTURE_PAGE_SIZE: pageSize must be at most 50/);
});

test('plugins: loading never imports plugins; planned/disabled/unknown ids are unavailable for an active source; a disabled one keeps its reservation', async () => {
  const site = (await load(withSources([{ id: 'docs', plugin: 'google-docs', owns: ['/guides'], settings: {} }, { id: 'wiki', plugin: 'notion', owns: ['/wiki'], settings: {} }, { id: 'x', plugin: 'nope', owns: ['/x'], settings: {} }]))).sites.get('a');
  const problems = checkSourcesWithRegistry(site.sources, registry).map((p) => `${p.code}: ${p.message}`).join('\n');
  assert.match(problems, /SOURCE_PLUGIN_UNAVAILABLE: source "docs": plugin "google-docs" \(Google Docs\) is disabled by configuration\. Shipped with this engine but not selected/);
  assert.match(problems, /SOURCE_PLUGIN_UNAVAILABLE: source "wiki": plugin "notion" \(Notion\) is planned, not installed/);
  assert.match(problems, /SOURCE_PLUGIN_UNAVAILABLE: source "x": plugin "nope" is not registered \(registered: local-markdown, fixture-pages, fixture-failing\)/);
  const loaded = (await load(withSources([
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './a-content' } },
    { id: 'docs', plugin: 'google-docs', owns: ['/guides'], settings: { folder: 'abc' }, enabled: false },
  ]))).sites.get('a');
  assert.deepEqual(checkSourcesWithRegistry(loaded.sources, registry), [], 'a disabled source may name an uninstalled plugin');
  const docs = loaded.sources.find((s) => s.id === 'docs');
  assert.equal(docs.enabled, false);
  assert.deepEqual(docs.owns, ['/guides']);
  // Its reservation still conflicts with another source.
  assert.match(await problemsOf(withSources([
    { id: 'content', plugin: 'local-markdown', owns: ['/guides/a'], settings: { root: './a-content' } },
    { id: 'docs', plugin: 'google-docs', owns: ['/guides'], settings: {}, enabled: false },
  ])), /SOURCE_OWNERSHIP_OVERLAP/);
});

test('credentials: environment variable names only; declared and required fields are checked against the plugin', async () => {
  const base = { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './p.json' } };
  const check = async (entry) => {
    const site = (await load(withSources([entry]))).sites.get('a');
    const resolved = resolvePluginSource(site.sources[0], registry);
    return resolved.ok ? '' : resolved.message;
  };
  assert.match(await check(base), /"credentials.token" is required by plugin "fixture-pages"/);
  assert.match(await problemsOf(withSources([{ ...base, credentials: { token: 'not a name' } }])), /must be an environment variable name/);
  assert.match(await check({ ...base, credentials: { token: 'T', password: 'P' } }), /"credentials.password" is not a credential of plugin "fixture-pages"/);
  assert.match(await problemsOf(withSources([{ id: 'c', plugin: 'local-markdown', owns: ['/'], settings: { root: './a' }, credentials: { token: 'T' } }])), /it declares none/);
});

test('operator.allowPrivateHosts: an operator-only field outside settings, per source, validated', async () => {
  const site = (await load(withSources([
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './a-content' } },
    { id: 'cms', plugin: 'fixture-failing', owns: ['/cms'], settings: { mode: 'ok' }, operator: { allowPrivateHosts: ['CMS.Internal', '10.0.0.5', '[fd00::1]'] } },
  ]))).sites.get('a');
  assert.deepEqual(site.sources[1].allowPrivateHosts, ['10.0.0.5', 'cms.internal', 'fd00::1']);
  assert.deepEqual(site.sources[0].allowPrivateHosts, []);
  assert.match(await problemsOf(withSources([{ id: 'c', plugin: 'local-markdown', owns: ['/'], settings: { root: './a' }, operator: { allowPrivateHosts: ['not a host!'] } }])), /is not a host name or IP address/);
  assert.match(await problemsOf(withSources([{ id: 'c', plugin: 'local-markdown', owns: ['/'], settings: { root: './a' }, operator: { other: 1 } }])), /unknown key "operator.other"/);
  // A plugin setting cannot widen it.
  assert.match(await problemsOf(withSources([{ id: 'c', plugin: 'local-markdown', owns: ['/'], settings: { root: './a', allowPrivateHosts: ['x'] } }])), /unknown setting "allowPrivateHosts"/);
});

test('ownership: normalized entries, reserved routes and overlaps across sources (list order never matters)', async () => {
  assert.deepEqual(parseOwnership('/help/'), { ok: true, ownership: { kind: 'prefix', path: '/help' }, text: '/help' });
  assert.deepEqual(parseOwnership('=/'), { ok: true, ownership: { kind: 'exact', path: '/' }, text: '=/' });
  assert.deepEqual(parseOwnership('/lessons/plant_basics'), {
    ok: true,
    ownership: { kind: 'prefix', path: '/lessons/plant_basics' },
    text: '/lessons/plant_basics',
  });
  for (const bad of ['help', '/Help', '/a//b', '/a/../b', '/media', '/media/x', '=/_preview', 42]) assert.equal(parseOwnership(bad).ok, false, String(bad));
  for (const bad of ['/a__b', '/_a', '/a_', '/a_-b']) assert.match(parseOwnership(bad).problem, /joined by single - or _/, bad);
  const p = (path) => ({ kind: 'prefix', path });
  const e = (path) => ({ kind: 'exact', path });
  assert.equal(ownsPath([p('/help')], '/help'), true);
  assert.equal(ownsPath([p('/help')], '/help/a'), true);
  assert.equal(ownsPath([p('/help')], '/helpful'), false);
  assert.equal(ownsPath([e('/')], '/'), true);
  assert.equal(ownsPath([e('/')], '/x'), false);
  assert.equal(ownsPath([p('/')], '/anything'), true);
  assert.equal(overlaps(p('/help'), p('/helpful')), false);
  assert.equal(overlaps(p('/help'), p('/help/x')), true);
  assert.equal(overlaps(p('/help'), e('/help/x')), true);
  assert.equal(overlaps(e('/'), p('/questions')), false);
  assert.equal(overlaps(p('/'), e('/')), true);
  const twoSources = (a, b) => withSources([
    { id: 'one', plugin: 'local-markdown', owns: a, settings: { root: './a' } },
    { id: 'two', plugin: 'local-markdown', owns: b, settings: { root: './b' } },
  ]);
  assert.match(await problemsOf(twoSources(['/'], ['/guides'])), /SOURCE_OWNERSHIP_OVERLAP: sources "one" \(\/\) and "two" \(\/guides\) both own the same pages; "one" owns the whole site/);
  assert.match(await problemsOf(twoSources(['/guides'], ['/'])), /"two" owns the whole site/);
  assert.match(await problemsOf(twoSources(['/help'], ['=/help/faq'])), /SOURCE_OWNERSHIP_OVERLAP/);
  assert.match(await problemsOf(twoSources(['/help'], ['/media'])), /reserved route/);
  await load(twoSources(['=/', '/help'], ['/helpful', '/guides']));
});
