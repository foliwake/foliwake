// Plugin registry: bundled local-markdown, packages
// from foliwake.plugins.json resolved from the file's directory, startup
// validation and the planned catalog.
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { PLANNED_PLUGINS, OPT_IN_CONNECTORS, SHIPPED_CONNECTORS, bundledRegistry, loadRegistry, registryFileOf } from '../../dist/sources/registry.js';
import { COMMUNITY_PACKAGE, FAILING_PACKAGE, REPO, installPlugins, registryOf, removeDir, tempDir } from './helpers.js';

const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));
async function deployment() {
  const dir = await tempDir('registry');
  dirs.push(dir);
  return dir;
}

// A package `name` whose index.js is `source` (ESM), plus a registry file naming `packages`.
async function writePackage(dir, name, source, { version = '1.0.0', manifest = {} } = {}) {
  const root = path.join(dir, 'node_modules', ...name.split('/'));
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name, version, type: 'module', main: 'index.js', ...manifest }));
  await writeFile(path.join(root, 'index.js'), source);
}
async function registryFile(dir, body) {
  counter += 1;
  const file = path.join(dir, `foliwake.plugins.${counter}.json`);
  await writeFile(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
}
const descriptorSource = (overrides = '') => `
export const descriptor = { id: 'acme-source', displayName: 'Acme', packageVersion: '0', apiVersion: 1, normalizationVersion: 'acme/1',
  configSchema: { type: 'object', properties: {} }, credentialSchema: [],
  capabilities: { readMode: 'observed-current', media: false, originKinds: ['element'], preservesLayout: false },
  help: { summary: 'Acme', links: [], supported: [], unsupported: [] }, ${overrides} };
export function createPlugin() { return { descriptor, validateConfig: () => ({ ok: true }), create: async () => ({}) }; }
`;
// Registry problems are never fatal: the affected plugins are unavailable, everything else loads.
async function rejects(file, pattern, code = 'SOURCE_PLUGIN_UNAVAILABLE') {
  const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: `${file}` } });
  assert.ok(registry.problems.length > 0, `expected a problem for ${file}`);
  assert.ok(registry.get('local-markdown'), 'bundled plugins stay available');
  const problem = registry.problems.find((p) => pattern.test(p.message));
  assert.ok(problem, registry.problems.map((p) => p.message).join('\n'));
  assert.equal(problem.code, code);
  return registry;
}
// Every case gets its own file name (the registry is loaded once per file and process).
let counter = 0;
test('bundled: local-markdown is always registered with the engine version; planned catalog has 10 providers; shipped connectors are disabled, never planned', async () => {
  const registry = bundledRegistry();
  const local = registry.get('local-markdown');
  assert.equal(local.descriptor.displayName, 'Markdown folder');
  assert.equal(local.bundled, true);
  assert.equal(local.package, null);
  assert.equal(local.apiVersion, 1);
  assert.equal(local.descriptor.capabilities.readMode, 'observed-current');
  assert.equal(local.descriptor.capabilities.preservesLayout, true);
  assert.deepEqual(local.descriptor.configSchema.required, ['root']);
  assert.equal(local.descriptor.configSchema.properties.root.kind, 'server-path');
  assert.deepEqual(registry.planned.map((p) => p.id), ['microsoft-word', 'notion', 'wordpress', 'ghost', 'aem', 'strapi', 'directus', 'contentful', 'sanity', 'custom-api']);
  for (const p of registry.planned) {
    assert.equal(p.status, 'planned');
    assert.ok(p.reason.length > 20);
    assert.ok(['documents', 'publishing', 'structured', 'git-and-custom'].includes(p.group));
  }
  assert.equal(registry.get('notion'), null, 'a planned entry is not a plugin');
  assert.equal(registry.stateOf('notion'), 'planned');
  assert.equal(PLANNED_PLUGINS.length, 10);
  for (const id of Object.keys(SHIPPED_CONNECTORS)) assert.ok(!PLANNED_PLUGINS.some((p) => p.id === id), `${id} is not in the planned catalog`);
  // Without any registry file the shipped connectors are not selected: disabled by configuration.
  assert.deepEqual(registry.disabled.map((p) => [p.id, p.status, p.origin, p.package]), Object.entries(SHIPPED_CONNECTORS).map(([id, name]) => [id, 'disabled', 'shipped', name]));
  assert.match(registry.disabledEntry('drupal').reason, /no plugin registry file; the engine's default would be .*foliwake\.plugins\.json.*\{"shipped": "drupal"\}/);
});

test('default registry file: next to the engine package.json; it names the first-party connectors, resolved as the engine\'s own dependencies', async () => {
  const { file, explicit } = registryFileOf({});
  assert.equal(explicit, false);
  assert.equal(path.basename(file), 'foliwake.plugins.json');
  const registry = await loadRegistry({ env: {} });
  assert.equal(registry.file, file);
  assert.deepEqual(registry.problems, []);
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown', 'drupal', 'git-markdown', 'google-docs', 'google-drive-markdown']);
  for (const id of ['drupal', 'git-markdown', 'google-docs', 'google-drive-markdown']) {
    assert.equal(registry.plannedEntry(id), null, `${id} is installed, not planned`);
    assert.equal(registry.get(id).origin, 'shipped');
    assert.equal(registry.get(id).package, SHIPPED_CONNECTORS[id]);
  }
  assert.equal(registry.get('local-markdown').origin, 'bundled');
  // The engine's default file selects every shipped connector except the opt-in ones, with the shipped form.
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).plugins, Object.keys(SHIPPED_CONNECTORS).filter((id) => !OPT_IN_CONNECTORS.includes(id)).map((id) => ({ shipped: id })));
  assert.deepEqual(registry.disabled.map((p) => p.id), [...OPT_IN_CONNECTORS], 'opt-in connectors are disabled by configuration by default');
  // Google Drive is no longer opt-in; without a registry file it is installed.
  assert.deepEqual(OPT_IN_CONNECTORS, []);
  assert.equal(registry.stateOf('google-drive-markdown'), 'installed');
});

test('an explicit registry file without google-drive-markdown still disables it, with the fix', async () => {
  const dir = await deployment();
  const registry = await registryOf(await registryFile(dir, { version: 1, plugins: [{ shipped: 'drupal' }] }));
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown', 'drupal']);
  assert.equal(registry.stateOf('google-drive-markdown'), 'disabled');
  assert.match(registry.disabledEntry('google-drive-markdown').reason, /To enable it, add \{"shipped": "google-drive-markdown"\}/);
});

test('an explicit registry replaces the default list: an empty one leaves only the bundled plugin', async () => {
  const dir = await deployment();
  const registry = await registryOf(await registryFile(dir, { version: 1, plugins: [] }));
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown']);
  // A shipped connector left out of an explicit file is "Disabled by configuration", not planned.
  for (const id of Object.keys(SHIPPED_CONNECTORS)) {
    assert.equal(registry.plannedEntry(id), null, `${id} is not planned`);
    assert.equal(registry.stateOf(id), 'disabled', id);
    assert.match(registry.disabledEntry(id).reason, new RegExp(`not selected in .*foliwake\\.plugins\\.\\d+\\.json\\. To enable it, add \\{"shipped": "${id}"\\}`));
    assert.match(registry.unavailableReason(id), /is disabled by configuration\. Shipped with this engine but not selected/);
  }
  assert.deepEqual(registry.unavailable, []);
  assert.equal(registry.stateOf('notion'), 'planned', 'genuinely planned providers stay planned');
});

test('deployment file: packages resolve from its directory; versions come from package.json; no engine branch', async () => {
  const dir = await deployment();
  const registry = await registryOf(await installPlugins(dir));
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown', 'fixture-pages', 'fixture-failing']);
  const community = registry.get('fixture-pages');
  assert.equal(community.package, COMMUNITY_PACKAGE);
  assert.equal(community.packageVersion, '1.2.3');
  assert.equal(community.descriptor.packageVersion, '1.2.3');
  assert.equal(community.normalizationVersion, 'fixture-pages/1');
  assert.equal(registry.get('fixture-failing').package, FAILING_PACKAGE);
  assert.equal(community.origin, 'package');
  assert.equal(registry.file, path.join(dir, 'foliwake.plugins.json'));
});

// An explicit file may deliberately select shipped connectors.
const shippedVersion = async (id) => JSON.parse(await readFile(path.join(REPO, 'plugins', id, 'package.json'), 'utf8')).version;

test('shipped entries: resolved from the engine installation wherever the file lives; omission disables; limits apply', async () => {
  const dir = await deployment(); // outside the checkout, no node_modules
  const registry = await registryOf(await registryFile(dir, { version: 1, plugins: [{ shipped: 'drupal', limits: { maxDownloadBytes: 1000 } }, { shipped: 'google-docs' }] }));
  assert.deepEqual(registry.problems, []);
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown', 'drupal', 'google-docs']);
  const drupal = registry.get('drupal');
  assert.equal(drupal.origin, 'shipped');
  assert.equal(drupal.package, '@foliwake/drupal');
  assert.equal(drupal.packageVersion, await shippedVersion('drupal'));
  assert.deepEqual(drupal.limits, { maxDownloadBytes: 1000 });
  assert.equal(registry.get('google-docs').limits, undefined);
  assert.equal(registry.get('git-markdown'), null, 'left out of the explicit file');
  assert.equal(registry.stateOf('git-markdown'), 'disabled');
  assert.equal(registry.plannedEntry('git-markdown'), null);
});

test('shipped and package entries together: a custom package next to the file and shipped connectors both load', async () => {
  const dir = await deployment();
  const file = await installPlugins(dir, { registry: { version: 1, plugins: [{ package: COMMUNITY_PACKAGE }, { shipped: 'git-markdown' }] } });
  const registry = await registryOf(file);
  assert.deepEqual(registry.problems, []);
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown', 'fixture-pages', 'git-markdown']);
  assert.equal(registry.get('fixture-pages').origin, 'package');
  assert.equal(registry.get('git-markdown').origin, 'shipped');
});

test('a package entry never falls back to the shipped copy: missing or broken is a clear problem; nothing else is affected', async () => {
  const dir = await deployment();
  // @foliwake/drupal is not installed next to this file: no substitution by the engine's copy.
  const missing = await rejects(await registryFile(dir, { version: 1, plugins: [{ package: '@foliwake/drupal' }, { shipped: 'google-docs' }] }), /cannot be resolved from/);
  const problem = missing.problems.find((p) => p.package === '@foliwake/drupal');
  assert.ok(problem.message.includes(dir), 'names the directory searched');
  assert.match(problem.message, /npm install @foliwake\/drupal/);
  assert.match(problem.message, /\{"shipped": "drupal"\}/, 'suggests the deliberate shipped form');
  assert.equal(missing.get('drupal'), null);
  // The drupal ID shows this problem (unavailable), not "disabled" or "planned".
  assert.equal(missing.stateOf('drupal'), 'unavailable');
  assert.equal(missing.unavailable.find((p) => p.id === 'drupal').origin, 'package');
  assert.match(missing.unavailableReason('drupal'), /cannot be used: plugins\[0\] \(@foliwake\/drupal\): cannot be resolved from/);
  assert.ok(missing.get('google-docs'), 'the shipped entry still loads');
  // A custom package that is missing: named, with its directory and the fix.
  const custom = await rejects(await registryFile(dir, { version: 1, plugins: [{ package: '@acme/gadget-source' }] }), /@acme\/gadget-source.*cannot be resolved from .*Install it in the deployment next to this file/);
  assert.equal(custom.plugins.size, 1);
  // A broken package: the problem names the package directory.
  await writePackage(dir, '@acme/broken', 'throw new Error("boom");');
  const broken = await rejects(await registryFile(dir, { version: 1, plugins: [{ package: '@acme/broken' }, { shipped: 'drupal' }] }), /cannot be imported \(boom\) \(package directory .*@acme/);
  assert.ok(broken.get('drupal'));
});

test('a pinned package entry overrides the shipped connector; ambiguous entries are refused', async () => {
  const dir = await deployment();
  // A different local version of @foliwake/drupal installed next to the registry file.
  const target = path.join(dir, 'node_modules', '@foliwake', 'drupal');
  await mkdir(path.dirname(target), { recursive: true });
  await cp(path.join(REPO, 'plugins', 'drupal'), target, { recursive: true, filter: (src) => !src.includes(`${path.sep}node_modules`) });
  const manifest = JSON.parse(await readFile(path.join(target, 'package.json'), 'utf8'));
  await writeFile(path.join(target, 'package.json'), JSON.stringify({ ...manifest, version: '0.1.1-pinned' }));
  await symlink(REPO, path.join(dir, 'node_modules', 'foliwake'), 'dir');
  await symlink(await realpath(path.join(REPO, 'node_modules', 'parse5')), path.join(dir, 'node_modules', 'parse5'), 'dir');
  const pinned = await registryOf(await registryFile(dir, { version: 1, plugins: [{ package: '@foliwake/drupal' }] }));
  assert.deepEqual(pinned.problems, []);
  assert.equal(pinned.get('drupal').packageVersion, '0.1.1-pinned');
  assert.equal(pinned.get('drupal').origin, 'package');

  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: '@foliwake/drupal', shipped: 'drupal' }] }), /names both "package" and "shipped"/);
  await rejects(await registryFile(dir, { version: 1, plugins: [{ shipped: 'wordpress' }] }), /unknown shipped connector "wordpress" \(shipped with this engine: drupal, git-markdown, google-docs, google-drive-markdown\)/);
  await rejects(await registryFile(dir, { version: 1, plugins: [{ shipped: 7 }] }), /unknown shipped connector 7/);
  await rejects(await registryFile(dir, { version: 1, plugins: [{ shipped: 'drupal', limits: { maxDiskBytes: 0 } }] }), /"limits" must be/);
  // The same plugin id twice (shipped + pinned package, or shipped twice): neither is used.
  const both = await rejects(await registryFile(dir, { version: 1, plugins: [{ shipped: 'drupal' }, { package: '@foliwake/drupal' }, { shipped: 'google-docs' }] }), /shipped "drupal": plugin id "drupal" is also registered by @foliwake\/drupal; neither is used/);
  assert.equal(both.get('drupal'), null);
  assert.ok(both.get('google-docs'));
  const twice = await rejects(await registryFile(dir, { version: 1, plugins: [{ shipped: 'drupal' }, { shipped: 'drupal' }] }), /also registered by shipped "drupal"; neither is used/);
  assert.equal(twice.problems.length, 1, 'two identical entries: one line');
  assert.equal(twice.stateOf('drupal'), 'unavailable');
});

test('a registered package with a planned id replaces the catalog entry', async () => {
  const dir = await deployment();
  await writePackage(dir, '@acme/docs', descriptorSource().replace("id: 'acme-source'", "id: 'google-docs'"));
  const registry = await registryOf(await registryFile(dir, { version: 1, plugins: [{ package: '@acme/docs' }] }));
  assert.ok(registry.get('google-docs'));
  assert.equal(registry.plannedEntry('google-docs'), null);
  assert.ok(!registry.planned.some((p) => p.id === 'google-docs'));
});

test('startup validation: file version, entries, resolution, exports, descriptor, API version, duplicates', async () => {
  const dir = await deployment();
  await rejects(await registryFile(dir, '{ not json'), /invalid JSON/);
  await rejects(await registryFile(dir, { version: 2, plugins: [] }), /unknown file version/);
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: '@acme/x', path: '/tmp' }] }), /must be \{"package"/);
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: '@acme/absent' }] }), /cannot be resolved/);

  await writePackage(dir, 'no-exports', 'export const x = 1;');
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: 'no-exports' }] }), /must export `descriptor` and `createPlugin\(\)`/);
  await writePackage(dir, 'bad-descriptor', descriptorSource("id: 'Bad Id'"));
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: 'bad-descriptor' }] }), /descriptor.id must match/);
  await writePackage(dir, 'bad-schema', descriptorSource("configSchema: { type: 'object', properties: { x: { type: 'array', title: 'X', items: { type: 'string', title: 'Y' } } } }"));
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: 'bad-schema' }] }), /maxItems/);
  await writePackage(dir, 'api-two', descriptorSource('apiVersion: 2'));
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: 'api-two' }] }), /apiVersion 2/, 'SOURCE_API_INCOMPATIBLE');
  await writePackage(dir, 'shadow-local', descriptorSource().replace("id: 'acme-source'", "id: 'local-markdown'"));
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: 'shadow-local' }] }), /already registered by the engine/);
  await writePackage(dir, 'acme-one', descriptorSource());
  await writePackage(dir, 'acme-two', descriptorSource());
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: 'acme-one' }, { package: 'acme-two' }] }), /plugin id "acme-source" is also registered by acme-two; neither is used/);
  await writePackage(dir, 'outside-entry', descriptorSource(), { manifest: { exports: '../../elsewhere.js' } });
  await rejects(await registryFile(dir, { version: 1, plugins: [{ package: 'outside-entry' }] }), /no ESM entry inside the package \(supported: package.json "exports" as a string/);
  // An explicitly named file must exist.
  await rejects(path.join(dir, 'missing.json'), /cannot read the file/);
  // Two packages with one id: neither is used; the unaffected plugin stays.
  await writePackage(dir, 'acme-three', descriptorSource().replace("id: 'acme-source'", "id: 'acme-other'"));
  const mixed = await rejects(await registryFile(dir, { version: 1, plugins: [{ package: 'acme-one' }, { package: 'acme-two' }, { package: 'acme-three' }] }), /neither is used/);
  assert.equal(mixed.get('acme-source'), null);
  assert.ok(mixed.get('acme-other'));
  assert.match(mixed.unavailableReason('acme-source'), /cannot be used/);
});
