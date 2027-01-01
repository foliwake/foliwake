// The audited loaders of the engine: the only dynamic imports whose specifier is not a string literal (design
// §18.4). Each exception matches exactly one call, by its file and its specifier expression, and states why it
// loads by a computed name and what it may load. The restriction is enforced by the loader before it imports
// anything, and checked here by running it, or, for a fixed name, by resolving the one literal the call's
// identifier is bound to. None of them can reach `packages/eligibility`, except that the operator of a server names
// the readers module, and what it is stays with the operator. A new computed import anywhere fails.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ROOT } from './code-shape.js';
import { resolveEdge } from './import-graph.js';

const PACKAGE_DIR = 'packages/eligibility/';

/**
 * A connector module of a fixed name, typed through a `string` constant so that the engine's compile does not
 * resolve the connector, which is built after the engine against its declarations.
 */
function fixedConnector(file, name, why) {
  return { file, expression: 'specifier', why, restriction: { kind: 'fixed', name } };
}

export const COMPUTED_IMPORT_EXCEPTIONS = [
  {
    file: 'src/bootstrap/launch.js',
    expression: 'engineModuleUrl(relative)',
    why: 'the launchers load the built engine module a command names, after its freshness check',
    restriction: { kind: 'engine-dist' },
  },
  {
    file: 'src/sources/registry-packages.ts',
    expression: 'pathToFileURL(target.entry).href',
    why: 'a content-source plugin package named in the plugin registry',
    restriction: { kind: 'plugin-entry' },
  },
  {
    file: 'src/server/one-port/readers.ts',
    expression: 'pathToFileURL(file).href',
    why: "the operator's own readers module: a file named by FOLIWAKE_READERS, loaded once when the server starts",
    restriction: { kind: 'operator-file' },
  },
  fixedConnector('src/sources/art-pull.ts', '@foliwake/git-markdown/art-tree', 'the art tree of git-markdown'),
  fixedConnector(
    'src/sources/docs-migration/check.ts',
    '@foliwake/google-drive-markdown/doc-check',
    'the document check of google-drive-markdown',
  ),
  fixedConnector('src/sources/docs-migration/versions.ts', '@foliwake/google-docs/blocks', 'the Docs converter'),
];

/** A fixed connector: the call's identifier is bound to that one literal, which lands outside the package. */
function checkFixed(exception, matched) {
  const { name } = exception.restriction;
  assert.equal(matched.constant, name, `${exception.file}:${matched.line}: the specifier is not the constant ${name}`);
  const target = resolveEdge(exception.file, name);
  assert.equal(target.kind, 'file', `${name} is not a workspace module`);
  assert.ok(!target.file.startsWith(PACKAGE_DIR), `${exception.file} loads from the eligibility package`);
}

const ENGINE_DIST_ESCAPES = ['../packages/eligibility/dist/bench/index.js', '../packages/eligibility/dist/index.js'];

/** The launcher refuses, before importing, any module outside the engine's dist/. */
async function checkEngineDist() {
  const { engineModuleUrl } = await import('../../src/bootstrap/launch.js');
  for (const escape of [...ENGINE_DIST_ESCAPES, '..', '.', path.join(ROOT, PACKAGE_DIR, 'dist/index.js')]) {
    assert.throws(() => engineModuleUrl(escape), /is not a module of the engine's dist/, escape);
  }
  assert.equal(engineModuleUrl('cli/main.js'), new URL(`file://${path.join(ROOT, 'dist/cli/main.js')}`).href);
}

function pluginPackage(dir, manifest, entry = null) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', ...manifest }));
  if (entry) symlinkSync(entry, path.join(dir, 'index.js'));
  return dir;
}

/** The registry loader refuses the eligibility package and any entry that leaves its package, before import. */
async function checkPluginEntry() {
  const { loadPackageDir } = await import('../../dist/sources/registry-packages.js');
  const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-loader-'));
  try {
    const eligibility = path.join(ROOT, PACKAGE_DIR);
    const linkedIn = path.join(ROOT, PACKAGE_DIR, 'dist/index.js');
    const refused = [
      [eligibility, /engine library/],
      [pluginPackage(path.join(base, 'named'), { name: '@foliwake/eligibility', main: 'x.js' }), /engine library/],
      [pluginPackage(path.join(base, 'up'), { name: 'up', main: '../outside.js' }), /no ESM entry inside/],
      [pluginPackage(path.join(base, 'link'), { name: 'link' }, linkedIn), /no ESM entry inside/],
    ];
    for (const [dir, problem] of refused) {
      const loaded = await loadPackageDir(dir);
      assert.equal(loaded.ok, false, dir);
      assert.match(loaded.problem, problem, dir);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

/** Only the operator's setting names the file, by its absolute path; nothing is loaded without the setting. */
async function checkOperatorFile() {
  const { serverSettings } = await import('../../dist/server/one-port/settings.js');
  const { loadReaders } = await import('../../dist/server/one-port/readers.js');
  for (const name of ['@foliwake/eligibility', './provider.mjs', 'file:///provider.mjs', 'data:text/javascript,']) {
    assert.throws(() => serverSettings({ FOLIWAKE_READERS: name }), /must be the absolute path/, name);
  }
  assert.equal((await loadReaders(serverSettings({}).readersFile))('a-site'), null);
}

const RESTRICTIONS = {
  'engine-dist': checkEngineDist,
  'plugin-entry': checkPluginEntry,
  'operator-file': checkOperatorFile,
};

/** Checks what an exception can load: the one call it matched, and its loader's refusals. */
export async function checkExceptionTarget(exception, matched) {
  if (exception.restriction.kind === 'fixed') return checkFixed(exception, matched);
  return RESTRICTIONS[exception.restriction.kind]();
}
