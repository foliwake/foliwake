// Descriptor, settings schema, validateConfig purity, the upstream binding,
// the package shape (registry loading, exports) and a strict typecheck of
// the package against the published declarations.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { PLUGIN_API_VERSION } from '../../../dist/sources/plugin-api.js';
import { loadPluginPackage } from '../../../dist/sources/conformance.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { REPO, createPlugin, descriptor, engineValidate, installPlugin, installed, ok, removeDir, settingsModule, tempDir } from './helpers.js';

const { bindingOf, canonicalRepository, readSettings } = settingsModule;

test('descriptor passes the engine validator; immutable-revision; one optional credential; declarative provider choice', () => {
  const checked = ok(engineValidate.validateDescriptor(descriptor), 'descriptor');
  assert.equal(PLUGIN_API_VERSION, 1);
  assert.equal(checked.id, 'git-markdown');
  assert.deepEqual(checked.capabilities, { readMode: 'immutable-revision', media: true, originKinds: ['file'], preservesLayout: true, dialects: ['blocks-v3'] });
  // driveImages: the Google credentials (same names as google-drive-markdown) are optional too.
  const credentials = checked.credentialSchema.map((c) => [c.name, c.required]);
  const google = ['serviceAccountKey', 'oauthClientId', 'oauthClientSecret', 'oauthRefreshToken'];
  assert.deepEqual(credentials, [...google.map((name) => [name, false]), ['token', false]]);
  const settings = ['repository', 'branch', 'subfolder', 'username', 'provider', 'driveImages'];
  assert.deepEqual(Object.keys(checked.configSchema.properties), settings);
  assert.deepEqual(checked.configSchema.properties.provider.enum, ['auto', 'github', 'gitlab']);
  // The branch a new source's form starts with (a string `default`; the setting stays required).
  assert.equal(checked.configSchema.properties.branch.default, 'main');
  assert.ok(checked.configSchema.required.includes('branch'));
  assert.notEqual(engineValidate.parseObjectSchema(descriptor.configSchema).schema, null);
  assert.equal(createPlugin().descriptor, descriptor);
});

test('engine schema: https accepted; http, file, ssh, embedded credentials, unknown keys and a credential value as a setting refused', () => {
  const schema = engineValidate.parseObjectSchema(descriptor.configSchema).schema;
  const ctx = { configDir: '/srv/site' };
  assert.equal(engineValidate.validateSettings(schema, { repository: 'https://github.com/acme/content', branch: 'main', subfolder: 'help', provider: 'auto' }, ctx).ok, true);
  for (const repository of ['http://github.com/acme/content', 'file:///srv/content.git', 'ssh://git@github.com/acme.git', 'https://user:pw@github.com/acme/content', 'git@github.com:acme/content.git']) {
    assert.equal(engineValidate.validateSettings(schema, { repository, branch: 'main' }, ctx).ok, false, repository);
  }
  assert.equal(engineValidate.validateSettings(schema, { repository: 'https://github.com/a/b', branch: 'main', token: 'x' }, ctx).ok, false, 'a credential value is not a setting');
  assert.equal(engineValidate.validateSettings(schema, { repository: 'https://github.com/a/b', branch: 'main', provider: 'bitbucket' }, ctx).ok, false);
  assert.equal(engineValidate.validateSettings(schema, { repository: 'https://github.com/a/b' }, ctx).ok, false, 'branch required');
});

test('validateConfig is pure and mirrors the engine request check with field diagnostics', () => {
  const plugin = createPlugin();
  const good = [
    { repository: 'https://github.com/acme/content.git', branch: 'release/2026-10', subfolder: 'docs/help/' },
    { repository: 'https://gitlab.com/group/sub/project', branch: 'main', provider: 'gitlab' },
    { repository: 'https://gitlab.example.test/team/site', branch: 'main', provider: 'gitlab' },
    { repository: 'https://git.internal:8443/team/site', branch: 'main', provider: 'gitlab' },
    { repository: 'https://github.com/acme/content', branch: 'main', subfolder: '.content' },
    { repository: 'https://gitlab.example.test/team/site', branch: 'main', provider: 'gitlab', username: 'gitlab+deploy-token-7' },
    { repository: 'https://github.com/acme/content', branch: 'main', username: 'x-access-token' },
  ];
  for (const settings of good) {
    const frozen = Object.freeze({ ...settings });
    assert.deepEqual(plugin.validateConfig(frozen), { ok: true }, JSON.stringify(settings));
    assert.deepEqual(plugin.validateConfig(frozen), { ok: true }, 'repeatable');
  }
  const base = { repository: 'https://github.com/acme/content', branch: 'main' };
  const cases = [
    [{ ...base, repository: 'http://github.com/a/b' }, 'repository'],
    [{ ...base, repository: 'file:///tmp/a.git' }, 'repository'],
    [{ ...base, repository: 'https://tok@github.com/a/b' }, 'repository'],
    [{ ...base, repository: 'https://github.com/a/b?access_token=abc' }, 'repository'],
    [{ ...base, repository: 'https://github.com/a/b#frag' }, 'repository'],
    [{ ...base, repository: 'https://github.com/' }, 'repository'],
    [{ ...base, repository: 'https://github.com/a/b/c' }, 'repository'],
    [{ ...base, repository: 'https://github.com/a' }, 'repository'],
    [{ ...base, repository: 'https://github.com/a%2Fb/c' }, 'repository'],
    [{ ...base, repository: 'https://github.com/a/b c' }, 'repository'],
    [{ ...base, repository: 'https://gitlab.com/onlyone' }, 'repository'],
    [{ ...base, repository: 'https://git.example.org/a/b' }, 'provider'],
    [{ ...base, repository: 'https://github.example.org/a/b', provider: 'github' }, 'provider'],
    [{ ...base, provider: 'gitlab' }, 'provider'],
    [{ ...base, repository: 'https://gitlab.com/a/b', provider: 'github' }, 'provider'],
    [{ ...base, provider: 'bitbucket' }, 'provider'],
    [{ ...base, branch: '--upload-pack=touch /tmp/x' }, 'branch'],
    [{ ...base, branch: 'a..b' }, 'branch'],
    [{ ...base, branch: 'feature/.hidden' }, 'branch'],
    [{ ...base, branch: 'x.lock' }, 'branch'],
    [{ ...base, branch: 'with space' }, 'branch'],
    [{ ...base, branch: 'a@{1}' }, 'branch'],
    [{ ...base, branch: '' }, 'branch'],
    [{ ...base, subfolder: '../outside' }, 'subfolder'],
    [{ ...base, subfolder: '/abs' }, 'subfolder'],
    [{ ...base, subfolder: 'a/./b' }, 'subfolder'],
    [{ ...base, subfolder: 'a//b' }, 'subfolder'],
    [{ ...base, subfolder: 'a\\b' }, 'subfolder'],
    [{ ...base, subfolder: '/' }, 'subfolder'],
    [{ ...base, username: 'a:b' }, 'username'],
    [{ ...base, username: 'with space' }, 'username'],
    [{ ...base, username: '' }, 'username'],
    [{ ...base, username: 7 }, 'username'],
    [{ ...base, extra: 1 }, 'extra'],
  ];
  for (const [settings, field] of cases) {
    const result = ok(engineValidate.validateConfigValidation(plugin.validateConfig(settings)), 'validateConfig');
    assert.equal(result.ok, false, JSON.stringify(settings));
    assert.ok(result.diagnostics.some((d) => d.field === field && d.code === 'SOURCE_CONFIG_INVALID'), `${field}: ${JSON.stringify(result)}`);
  }
});

test('binding: canonical repository address plus folder; branch, provider and URL spelling are not identity', () => {
  const a = readSettings({ repository: 'https://GitHub.com:443/acme/Content.git/', branch: 'main', subfolder: 'help/' });
  const b = readSettings({ repository: 'https://github.com/acme/Content', branch: 'release', subfolder: 'help', provider: 'github' });
  assert.equal(bindingOf(a), 'https://github.com/acme/Content#help');
  assert.equal(bindingOf(a), bindingOf(b));
  assert.notEqual(bindingOf(a), bindingOf(readSettings({ repository: 'https://github.com/acme/Content', branch: 'main', subfolder: 'guides' })));
  assert.equal(bindingOf(readSettings({ repository: 'https://gitlab.com/g/s/p.git', branch: 'main' })), 'https://gitlab.com/g/s/p');
  assert.equal(canonicalRepository('https://git.internal:8443/team/site.git'), 'https://git.internal:8443/team/site');
});

test('package: "." and the art tree of `art pull` are exported; the registry loads "."; no test entry', async () => {
  const pkg = JSON.parse(await readFile(path.join(installed.packageDir, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.exports, {
    '.': './dist/index.js',
    './art-tree': './dist/lib/art-tree.js',
    './package.json': './package.json',
  });
  assert.equal(pkg.name, '@foliwake/git-markdown');
  const google = { '@foliwake/google-docs': 'workspace:*' };
  assert.deepEqual(pkg.dependencies, google, 'one runtime dependency: the shared Google code (driveImages)');
  const entry = await import(path.join(installed.packageDir, 'dist', 'index.js'));
  assert.deepEqual(Object.keys(entry).sort(), ['GIT_MARKDOWN_ID', 'GIT_MARKDOWN_NORMALIZATION', 'createPlugin', 'descriptor']);
  const require = createRequire(path.join(path.dirname(installed.registryFile), 'registry.cjs'));
  const builtEntry = path.join(await realpath(installed.packageDir), 'dist', 'index.js');
  assert.equal(require.resolve('@foliwake/git-markdown'), builtEntry);
  assert.throws(() => require.resolve('@foliwake/git-markdown/lib/plugin.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  assert.deepEqual(registry.problems, []);
  const registered = registry.get('git-markdown');
  assert.equal(registered.package, '@foliwake/git-markdown');
  assert.equal(registered.packageVersion, '0.2.0');
  const kit = await loadPluginPackage(installed.packageDir);
  assert.equal(kit.id, 'git-markdown');
});

test('the package typechecks strictly (checkJs, strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes) against the published declarations', async () => {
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
