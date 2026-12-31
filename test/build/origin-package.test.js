// The origin lives in the @foliwake/origin workspace package. The old dist/origin/* paths stay as pure
// re-exports, so every export there is the same object as in the package: one class per name and one
// readGrants storage per process. The package imports only itself, Node built-ins and what it declares.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import ts from 'typescript';

import { PROJECT_ROOT } from '../integration/helpers.js';

const PACKAGE = path.join(PROJECT_ROOT, 'packages/origin');
const SHIM_DIR = path.join(PROJECT_ROOT, 'src/origin');
const manifest = JSON.parse(await readFile(path.join(PACKAGE, 'package.json'), 'utf8'));
// The public modules. The other files in src/ are internal to the package: no subpath, no shim.
const moduleNames = [
  'asset-urls',
  'bounded-map',
  'hosts',
  'indexes',
  'read-broker',
  'record-admission',
  'response-cache',
  'route-access',
  'server',
  'service-token',
];
const sourceNames = (await readdir(path.join(PACKAGE, 'src'))).map((file) => path.basename(file, '.ts'));

function packageNameOf(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

test('every public module has an exported subpath with a declaration, and nothing else is exported', async () => {
  const exportedModules = Object.keys(manifest.exports).filter((subpath) => subpath !== './package.json');
  assert.deepEqual(exportedModules.sort(), moduleNames.map((name) => `./${name}`).sort());
  for (const name of moduleNames) {
    const target = manifest.exports[`./${name}`];
    assert.deepEqual(target, { types: `./dist/${name}.d.ts`, default: `./dist/${name}.js` }, name);
    await readFile(path.join(PACKAGE, target.types)); // throws when the declaration is missing
  }
});

test('src/origin holds nothing but re-exports of the package', async () => {
  assert.deepEqual((await readdir(SHIM_DIR)).map((file) => path.basename(file, '.ts')).sort(), [...moduleNames].sort());
  for (const name of moduleNames) {
    const source = await readFile(path.join(SHIM_DIR, `${name}.ts`), 'utf8');
    const code = source.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('//'));
    assert.deepEqual(code, [`export * from '@foliwake/origin/${name}';`], name);
  }
});

test('old dist/origin paths export the same objects as the package, readGrants and classes included', async () => {
  for (const name of moduleNames) {
    const packaged = await import(`@foliwake/origin/${name}`);
    const shim = await import(pathToFileURL(path.join(PROJECT_ROOT, 'dist/origin', `${name}.js`)).href);
    assert.deepEqual(Object.keys(shim).sort(), Object.keys(packaged).sort(), name);
    for (const key of Object.keys(packaged)) assert.equal(shim[key], packaged[key], `${name}: ${key}`);
  }
  const { readGrants } = await import('@foliwake/origin/server');
  assert.equal(typeof readGrants.run, 'function', 'readGrants is the AsyncLocalStorage instance');
});

test('package sources import only package files, Node built-ins and declared dependencies', async () => {
  const declared = new Set(Object.keys(manifest.dependencies));
  for (const name of sourceNames) {
    const source = await readFile(path.join(PACKAGE, 'src', `${name}.ts`), 'utf8');
    for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
      if (specifier.startsWith('./')) continue;
      assert.ok(isBuiltin(specifier) || declared.has(packageNameOf(specifier)), `${name}.ts imports ${specifier}`);
    }
  }
});

test('the package packs its built dist/ and every exported file', async () => {
  const { stdout } = await promisify(execFile)('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: PACKAGE, maxBuffer: 64 << 20 });
  const files = new Set(JSON.parse(stdout)[0].files.map((file) => file.path));
  for (const required of ['package.json', 'LICENSE', 'README.md', 'dist/.build-stamp', 'dist/.build-manifest.json']) assert.ok(files.has(required), required);
  for (const name of moduleNames) {
    assert.ok(files.has(`dist/${name}.js`), name);
    assert.ok(files.has(`dist/${name}.d.ts`), name);
  }
  assert.deepEqual([...files].filter((file) => file.endsWith('.map') || file.startsWith('src/')), []);
});
