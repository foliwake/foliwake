// Descriptor, settings schema, validateConfig purity, the upstream binding,
// the package shape (registry loading, exports, no runtime dependencies) and
// a strict typecheck of the package against the published declarations.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { loadPluginPackage } from '../../../dist/sources/conformance.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { REPO, createPlugin, descriptor, engineValidate, installPlugin, installed, ok, removeDir, settingsModule, tempDir } from './helpers.js';

const { bindingOf, normalizeSettings } = settingsModule;

test('descriptor passes the engine validator: observed-current, media, element origins, two optional credential references', () => {
  const checked = ok(engineValidate.validateDescriptor(descriptor), 'descriptor');
  assert.equal(checked.id, 'drupal');
  assert.deepEqual(checked.capabilities, { readMode: 'observed-current', media: true, originKinds: ['element'], preservesLayout: false });
  assert.deepEqual(checked.credentialSchema.map((c) => [c.name, c.required]), [['username', false], ['password', false]]);
  assert.deepEqual(Object.keys(checked.configSchema.properties), ['baseUrl', 'languages', 'list', 'listPath']);
  assert.notEqual(engineValidate.parseObjectSchema(descriptor.configSchema).schema, null);
  assert.equal(createPlugin().descriptor, descriptor);
  assert.ok(descriptor.help.unsupported.some((u) => /Tags/.test(u)), 'tags are documented as not published yet');
});

test('engine schema: accepts the pilot settings; refuses non-http URLs, credentials in URLs, unknown keys and bad language entries', () => {
  const schema = engineValidate.parseObjectSchema(descriptor.configSchema).schema;
  const ctx = { configDir: '/srv/site' };
  const good = { baseUrl: 'http://127.0.0.1:8888', languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }], list: true, listPath: '/articles' };
  assert.equal(engineValidate.validateSettings(schema, good, ctx).ok, true);
  assert.equal(engineValidate.validateSettings(schema, { ...good, listPath: '/all_articles' }, ctx).ok, true);
  for (const bad of [
    { ...good, baseUrl: 'ftp://x.org' },
    { ...good, baseUrl: 'https://u:p@x.org' },
    { ...good, extra: 1 },
    { ...good, languages: [{ langcode: 'EN' }] },
    { ...good, languages: [{ langcode: 'en', prefix: 'x' }] },
    { ...good, listPath: '/Articles' },
    { ...good, listPath: '/all__articles' },
    { languages: good.languages },
  ]) assert.equal(engineValidate.validateSettings(schema, bad, ctx).ok, false, JSON.stringify(bad));
});

test('validateConfig is pure and gives field diagnostics', () => {
  const plugin = createPlugin();
  const good = Object.freeze({ baseUrl: 'https://cms.example.org/drupal/', languages: Object.freeze([Object.freeze({ langcode: 'en', drupalPrefix: '' }), Object.freeze({ langcode: 'pt-br' })]) });
  assert.deepEqual(plugin.validateConfig(good), { ok: true });
  assert.deepEqual(plugin.validateConfig(good), { ok: true });
  const base = { baseUrl: 'https://cms.example.org', languages: [{ langcode: 'en' }] };
  const cases = [
    [{ ...base, baseUrl: 'https://cms.example.org/?q=1' }, 'baseUrl'],
    [{ ...base, baseUrl: 'https://cms.example.org/#x' }, 'baseUrl'],
    [{ ...base, baseUrl: 'https://cms.example.org/a%20b' }, 'baseUrl'],
    [{ ...base, languages: [] }, 'languages'],
    [{ ...base, languages: [{ langcode: 'en' }, { langcode: 'en' }] }, 'languages[1].langcode'],
    [{ ...base, languages: [{ langcode: 'en' }, { langcode: 'es', pathPrefix: '' }] }, 'languages[1].pathPrefix'],
    [{ ...base, languages: [{ langcode: 'en', pathPrefix: 'media' }] }, 'languages[0].pathPrefix'],
    [{ ...base, languages: [{ langcode: 'en', drupalPrefix: 'a/b' }] }, 'languages[0].drupalPrefix'],
    [{ ...base, languages: [{ langcode: 'en', listTitle: ' ' }] }, 'languages[0].listTitle'],
    [{ ...base, listPath: '/media/x' }, 'listPath'],
    [{ ...base, list: 'yes' }, 'list'],
    [{ ...base, username: 'x' }, 'username'],
  ];
  for (const [settings, field] of cases) {
    const result = ok(engineValidate.validateConfigValidation(plugin.validateConfig(settings)), 'validateConfig');
    assert.equal(result.ok, false, JSON.stringify(settings));
    assert.ok(result.diagnostics.some((d) => d.field === field && d.code === 'SOURCE_CONFIG_INVALID'), `${field}: ${JSON.stringify(result)}`);
  }
});

test('defaults and binding: Drupal prefix = langcode, website prefix empty for the first language; binding is address + type only', () => {
  const s = normalizeSettings({ baseUrl: 'http://127.0.0.1:8888/', languages: [{ langcode: 'en' }, { langcode: 'es' }] });
  assert.deepEqual(s.languages, [{ langcode: 'en', drupalPrefix: 'en', pathPrefix: '', listTitle: 'Articles' }, { langcode: 'es', drupalPrefix: 'es', pathPrefix: 'es', listTitle: 'Articles' }]);
  assert.equal(s.baseUrl, 'http://127.0.0.1:8888');
  assert.equal(s.list, true);
  assert.equal(s.listPath, '/articles');
  assert.equal(bindingOf(s), 'http://127.0.0.1:8888#node--article');
  assert.equal(bindingOf(normalizeSettings({ baseUrl: 'http://127.0.0.1:8888', languages: [{ langcode: 'es' }], list: false })), bindingOf(s));
});

test('package: only "." is exported, no runtime dependencies; the registry loads it from foliwake.plugins.json', async () => {
  const pkg = JSON.parse(await readFile(path.join(installed.packageDir, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.exports, { '.': './dist/index.js', './package.json': './package.json' });
  assert.equal(pkg.name, '@foliwake/drupal');
  assert.deepEqual(pkg.dependencies, { parse5: '7.3.0' }, 'one runtime dependency, pinned exactly: the WHATWG HTML parser');
  const root = JSON.parse(await readFile(path.join(REPO, 'package.json'), 'utf8'));
  // The engine also needs parse5 at run time since `dev --remote`: it is a runtime dependency of the repository now.
  assert.equal(root.dependencies.parse5 ?? root.devDependencies.parse5, '7.3.0', 'the repository pins the same version (tests install it from there)');
  assert.match(await readFile(path.join(REPO, 'pnpm-lock.yaml'), 'utf8'), /\n {2}parse5@7\.3\.0:/);
  const require = createRequire(path.join(path.dirname(installed.registryFile), 'registry.cjs'));
  assert.equal(require.resolve('@foliwake/drupal'), path.join(await realpath(installed.packageDir), 'dist', 'index.js'));
  assert.throws(() => require.resolve('@foliwake/drupal/lib/session.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  assert.deepEqual(registry.problems, []);
  assert.equal(registry.get('drupal').packageVersion, '0.1.0');
  assert.equal(registry.plannedEntry('drupal'), null, 'the installed plugin replaces the planned catalog entry');
  assert.equal((await loadPluginPackage(installed.packageDir)).id, 'drupal');
});

test('the package typechecks strictly against the published declarations', async () => {
  const dir = await tempDir('tsc');
  try {
    const { packageDir } = await installPlugin(dir);
    await mkdir(path.join(dir, 'node_modules', '@types'), { recursive: true });
    await symlink(path.join(REPO, 'node_modules', '@types', 'node'), path.join(dir, 'node_modules', '@types', 'node'), 'dir');
    const tsc = path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
    const run = await promisify(execFile)(process.execPath, [tsc, '-p', path.join(packageDir, 'tsconfig.json')], { cwd: packageDir }).then(
      () => ({ code: 0, out: '' }),
      (error) => ({ code: error.code, out: `${error.stdout}${error.stderr}` }),
    );
    assert.equal(run.code, 0, run.out);
  } finally {
    await removeDir(dir);
  }
});

test('the temporary HTML → Markdown conversion is isolated: only lib/convert-temporary.js reaches lib/temporary-markdown/', async () => {
  const { readdir } = await import('node:fs/promises');
  const lib = path.join(installed.packageDir, 'dist', 'lib');
  for (const name of (await readdir(lib)).filter((n) => n.endsWith('.js'))) {
    const text = await readFile(path.join(lib, name), 'utf8');
    const reaches = /from '\.\/temporary-markdown\//.test(text) || /import\('\.\/temporary-markdown\//.test(text);
    assert.equal(reaches, name === 'convert-temporary.js', `${name} must use ./convert-temporary.js, not lib/temporary-markdown/ directly`);
  }
  const index = await readFile(path.join(installed.packageDir, 'dist', 'index.js'), 'utf8');
  assert.doesNotMatch(index, /temporary-markdown/);
  const boundary = await readFile(path.join(lib, 'convert-temporary.js'), 'utf8');
  assert.match(boundary, /TEMPORARY until the document model API exists — NOT a shared or universal/);
  const pkg = JSON.parse(await readFile(path.join(REPO, 'package.json'), 'utf8'));
  assert.ok(!Object.keys(pkg.exports).some((k) => /html|markdown/.test(k)), 'no public plugin-API export for the conversion');
});
