// A connector shipped with the engine that fails to load shows its real
// problem and remedy (state `unavailable`), never "planned" and never
// "disabled"; a shipped connector the registry file does not select is
// "Disabled by configuration". The registry-level
// cases use loadRegistry's `engineDir` seam with a temporary engine
// installation; the CLI case runs `foliwake plugins` from a temporary copy of
// the engine runtime layout (dist/, launchers, package.json, default registry)
// whose node_modules holds a broken @foliwake/drupal.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';

import { pluginState, pluginsView } from '../../dist/admin/sources.js';
import { SHIPPED_CONNECTORS, loadRegistry } from '../../dist/sources/registry.js';
import { REPO, removeDir, tempDir } from './helpers.js';

const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));

const REMEDY = /Reinstall the engine's dependencies \(`pnpm install --frozen-lockfile` in a checkout, or rebuild the image\), or fix the package/;

const descriptorSource = (id, overrides = '') => `
export const descriptor = { id: '${id}', displayName: 'Fake ${id}', packageVersion: '0', apiVersion: 1, normalizationVersion: '${id}/1',
  configSchema: { type: 'object', properties: {} }, credentialSchema: [],
  capabilities: { readMode: 'observed-current', media: false, originKinds: ['element'], preservesLayout: false },
  help: { summary: 'Fake', links: [], supported: [], unsupported: [] }, ${overrides} };
export function createPlugin() { return { descriptor, validateConfig: () => ({ ok: true }), create: async () => ({}) }; }
`;

// A temporary engine installation: node_modules/@foliwake/<id> written from `packages` (id → index.js source, or null: absent).
async function engine(packages, { registry = { version: 1, plugins: Object.keys(SHIPPED_CONNECTORS).map((id) => ({ shipped: id })) } } = {}) {
  const dir = await tempDir('shipped-engine');
  dirs.push(dir);
  for (const [id, source] of Object.entries(packages)) {
    if (source === null) continue;
    const root = path.join(dir, 'node_modules', '@foliwake', id);
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: `@foliwake/${id}`, version: '9.9.9', type: 'module', exports: { '.': './index.js' } }));
    await writeFile(path.join(root, 'index.js'), source);
  }
  await writeFile(path.join(dir, 'foliwake.plugins.json'), JSON.stringify(registry));
  return dir;
}

// The checks every failing shipped connector must pass: unavailable with its problem, not planned, not disabled.
function assertUnavailable(registry, id, pattern) {
  assert.equal(registry.get(id), null, id);
  assert.equal(registry.stateOf(id), 'unavailable', id);
  assert.equal(registry.plannedEntry(id), null, `${id} is not planned`);
  assert.equal(registry.disabledEntry(id), null, `${id} is not disabled`);
  assert.ok(!registry.planned.some((p) => p.id === id));
  const entry = registry.unavailable.find((p) => p.id === id);
  assert.ok(entry, `${id} listed as unavailable`);
  assert.deepEqual([entry.status, entry.origin, entry.package], ['unavailable', 'shipped', SHIPPED_CONNECTORS[id]]);
  assert.match(entry.reason, pattern);
  const reason = registry.unavailableReason(id);
  assert.match(reason, new RegExp(`^plugin "${id}" is shipped with this engine but cannot be loaded: `));
  assert.match(reason, pattern);
  assert.doesNotMatch(reason, /planned|Not available yet|disabled by configuration/i);
  // The admin views: /api/plugins entry and the per-source state.
  const view = pluginsView(registry).plugins.find((p) => p.id === id);
  assert.deepEqual([view.status, view.origin], ['unavailable', 'shipped']);
  assert.match(view.reason, pattern);
  assert.ok(!pluginsView(registry).planned.some((p) => p.id === id));
  const state = pluginState(registry, id);
  assert.equal(state.state, 'unavailable');
  assert.match(state.reason, pattern);
}

test('shipped connector with a broken import, a missing package or the wrong plugin id: unavailable with the real problem and the remedy', async () => {
  const dir = await engine({
    drupal: "import 'example-missing-dependency';\n" + descriptorSource('drupal'),
    'git-markdown': descriptorSource('not-git-markdown'),
    'google-docs': null,
    'google-drive-markdown': null,
  });
  const registry = await loadRegistry({ env: {}, engineDir: dir });
  assert.equal(registry.file, path.join(dir, 'foliwake.plugins.json'));
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown']);
  assert.equal(registry.problems.length, 4);
  assert.ok(registry.problems.every((p) => p.origin === 'shipped'));
  assertUnavailable(registry, 'drupal', /the connector shipped with this engine cannot be loaded: cannot be imported \(Cannot find package 'example-missing-dependency'/);
  assertUnavailable(registry, 'drupal', REMEDY);
  assertUnavailable(registry, 'git-markdown', /registers plugin id "not-git-markdown"; the engine installation is inconsistent/);
  assertUnavailable(registry, 'git-markdown', REMEDY);
  assertUnavailable(registry, 'google-docs', /the connector shipped with this engine is missing: @foliwake\/google-docs cannot be resolved from the engine directory .*Reinstall the engine/);
  assertUnavailable(registry, 'google-drive-markdown', /the connector shipped with this engine is missing: @foliwake\/google-drive-markdown cannot be resolved/);
  assert.deepEqual(registry.disabled, []);
  assert.equal(registry.stateOf('notion'), 'planned', 'genuinely planned providers stay planned');
});

test('shipped connector built for another plugin API: unavailable (SOURCE_API_INCOMPATIBLE) with the remedy; the others load', async () => {
  const dir = await engine({ drupal: descriptorSource('drupal', 'apiVersion: 2'), 'git-markdown': descriptorSource('git-markdown'), 'google-docs': descriptorSource('google-docs'), 'google-drive-markdown': descriptorSource('google-drive-markdown') });
  const registry = await loadRegistry({ env: {}, engineDir: dir });
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown', 'git-markdown', 'google-docs', 'google-drive-markdown']);
  assertUnavailable(registry, 'drupal', /apiVersion 2/);
  assertUnavailable(registry, 'drupal', REMEDY);
  assert.equal(registry.unavailable.find((p) => p.id === 'drupal').code, 'SOURCE_API_INCOMPATIBLE');
  assert.equal(registry.get('git-markdown').origin, 'shipped');
});

test('an unusable registry file selects nothing: the shipped connectors are unavailable with the file problem, not disabled', async () => {
  const dir = await engine({ drupal: descriptorSource('drupal') });
  const bad = path.join(dir, 'broken.plugins.json');
  await writeFile(bad, '{ not json');
  const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: bad }, engineDir: dir });
  assert.equal(registry.problems.length, 1);
  assert.deepEqual(registry.disabled, []);
  for (const id of Object.keys(SHIPPED_CONNECTORS)) {
    assert.equal(registry.stateOf(id), 'unavailable', id);
    assert.match(registry.unavailableReason(id), /the plugin registry file cannot be used, so no shipped connector was loaded: .*broken\.plugins\.json: invalid JSON/);
  }
});

test('a shipped connector the registry file does not select: "Disabled by configuration" with the fix, in the registry and the admin views', async () => {
  const dir = await engine({ drupal: descriptorSource('drupal'), 'git-markdown': descriptorSource('git-markdown') }, { registry: { version: 1, plugins: [{ shipped: 'drupal' }] } });
  const registry = await loadRegistry({ env: {}, engineDir: dir });
  assert.deepEqual(registry.problems, []);
  assert.deepEqual([...registry.plugins.keys()], ['local-markdown', 'drupal']);
  assert.deepEqual(registry.disabled.map((p) => p.id), ['git-markdown', 'google-docs', 'google-drive-markdown']);
  const view = pluginsView(registry);
  const off = view.plugins.find((p) => p.id === 'git-markdown');
  assert.deepEqual([off.status, off.origin, off.package, off.displayName], ['disabled', 'shipped', '@foliwake/git-markdown', 'Git repository (Markdown)']);
  assert.match(off.reason, /not selected in .*foliwake\.plugins\.json\. To enable it, add \{"shipped": "git-markdown"\}/);
  assert.equal(off.configSchema, undefined, 'no schema: it cannot be configured');
  assert.ok(!view.planned.some((p) => p.id === 'git-markdown'));
  const state = pluginState(registry, 'google-docs');
  assert.equal(state.state, 'disabled');
  assert.match(state.reason, /^plugin "google-docs" \(Google Docs\) is disabled by configuration\. Shipped with this engine but not selected/);
});

// The engine runtime layout (what a checkout or the image runs) copied to `dir`, with every
// third-party dependency linked and @foliwake/* replaced by `foliwake` (id → directory).
async function engineCopy(dir, foliwake) {
  await cp(path.join(REPO, 'dist'), path.join(dir, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
  await cp(path.join(REPO, 'src', 'bootstrap'), path.join(dir, 'src', 'bootstrap'), { recursive: true });
  await cp(path.join(REPO, 'src', 'cli', 'foliwake.js'), path.join(dir, 'src', 'cli', 'foliwake.js'));
  await cp(path.join(REPO, 'package.json'), path.join(dir, 'package.json'));
  await cp(path.join(REPO, 'foliwake.plugins.json'), path.join(dir, 'foliwake.plugins.json'));
  const modules = path.join(dir, 'node_modules');
  await mkdir(path.join(modules, '@foliwake'), { recursive: true });
  for (const name of await readdir(path.join(REPO, 'node_modules'))) {
    if (name === '@foliwake' || name.startsWith('.')) continue;
    await symlink(await realpath(path.join(REPO, 'node_modules', name)), path.join(modules, name), 'dir');
  }
  for (const [id, target] of Object.entries(foliwake)) await symlink(target, path.join(modules, '@foliwake', id), 'dir');
  // The open CLI, an oclif plugin of the engine: most commands (`source plugins` too) are its.
  const cli = await realpath(path.join(REPO, 'node_modules', '@foliwake', 'cli'));
  await symlink(cli, path.join(modules, '@foliwake', 'cli'), 'dir');
  // The engine's library packages (read only here; nothing is built in this copy).
  const libraries = [
    'plugin-api',
    'versioned-repository',
    'eligibility',
    'release-formats',
    'origin',
    'indexed-file',
    'tabular-core',
  ];
  const appPackages = ['blocks-contract', 'server', 'client', 'react', 'next'];
  for (const library of [...libraries, ...appPackages]) {
    if (!(library in foliwake)) await symlink(path.join(REPO, 'packages', library), path.join(modules, '@foliwake', library), 'dir');
  }
}

test('CLI `plugins` (text and --json) with a broken shipped @foliwake/drupal: unavailable with a fixed text, the loading error and the remedy only under --debug, not planned; exit 1', async () => {
  const dir = await tempDir('shipped-cli');
  dirs.push(dir);
  const broken = path.join(dir, 'broken-drupal');
  await mkdir(broken);
  await writeFile(path.join(broken, 'package.json'), JSON.stringify({ name: '@foliwake/drupal', version: '0.1.0', type: 'module', exports: { '.': './index.js' } }));
  await writeFile(path.join(broken, 'index.js'), "import 'example-missing-dependency';\nexport const descriptor = {};\n");
  const root = path.join(await realpath(dir), 'engine'); // the engine locates itself by its real path
  await engineCopy(root, { drupal: broken, 'git-markdown': path.join(REPO, 'plugins', 'git-markdown'), 'google-docs': path.join(REPO, 'plugins', 'google-docs'), 'google-drive-markdown': path.join(REPO, 'plugins', 'google-drive-markdown') });
  const env = { ...process.env, NODE_NO_WARNINGS: '1' };
  for (const name of Object.keys(env)) if (/^FOLIWAKE_PLUGINS$/.test(name)) delete env[name];
  const run = (args) => promisify(execFile)(process.execPath, [path.join(root, 'src', 'cli', 'foliwake.js'), ...args], { cwd: os.tmpdir(), env }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error) => ({ code: error.code, stdout: error.stdout }),
  );
  const json = await run(['source', 'plugins', '--json']);
  assert.equal(json.code, 1);
  const report = JSON.parse(json.stdout);
  assert.equal(report.registryFile, true);
  assert.doesNotMatch(json.stdout, new RegExp(root));
  assert.deepEqual(report.plugins.map((p) => [p.id, p.origin]), [['local-markdown', 'bundled'], ['git-markdown', 'shipped'], ['google-docs', 'shipped'], ['google-drive-markdown', 'shipped']]);
  assert.deepEqual(report.unavailable.map((p) => [p.id, p.status, p.origin]), [['drupal', 'unavailable', 'shipped']]);
  assert.equal(report.unavailable[0].reason, 'This plugin cannot be loaded.');
  assert.doesNotMatch(json.stdout, /example-missing-dependency/);
  assert.deepEqual(report.disabled, [], 'the default file selects every shipped connector');
  assert.ok(!report.planned.some((p) => p.id === 'drupal'), 'not planned');
  const text = await run(['source', 'plugins']);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /Unavailable \(cannot be configured until fixed\):\n {2}drupal {10}Drupal \(articles\) \(shipped\) · This plugin cannot be loaded\./);
  const { stderr: debug } = await promisify(execFile)(process.execPath, [path.join(root, 'src', 'cli', 'foliwake.js'), 'source', 'plugins', '--debug'], { cwd: os.tmpdir(), env }).catch((error) => error);
  assert.match(debug, /plugins\[0\] \(@foliwake\/drupal\): the connector shipped with this engine cannot be loaded: .*example-missing-dependency/);
  assert.match(debug, REMEDY);
  const plannedSection = text.stdout.split('\nPlanned')[1]?.split('\nProblems')[0] ?? '';
  assert.doesNotMatch(plannedSection, /drupal/, 'drupal is not in the planned list');
});
