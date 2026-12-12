// The minimal source plugin of @foliwake/plugin-api (packages/plugin-api/examples) is a working plugin:
// compiled with tsc against the package's own strict settings into a plugin package of its own, it is
// loaded as the deployment registry loads a package and passes the conformance kit.
import '../isolate-ledger.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadPluginPackage, runConformance } from '../../dist/sources/conformance.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PACKAGE = path.join(REPO, 'packages', 'plugin-api');
const EXAMPLE = path.join(PACKAGE, 'examples', 'minimal-source-plugin.ts');

const pluginDir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-plugin-api-example-'));
after(() => rmSync(pluginDir, { recursive: true, force: true }));

// A tsconfig in `outDir` that extends the package's own and emits the example alone.
function exampleTsconfig(outDir) {
  const compilerOptions = {
    noEmit: false,
    outDir,
    // The package root: the example's `@foliwake/plugin-api` types resolve to the package's own src/.
    rootDir: PACKAGE,
    typeRoots: [path.join(REPO, 'node_modules', '@types')],
  };
  const tsconfig = { extends: path.join(PACKAGE, 'tsconfig.json'), compilerOptions, files: [EXAMPLE], include: [] };
  const file = path.join(outDir, 'tsconfig.json');
  writeFileSync(file, JSON.stringify(tsconfig));
  return file;
}

function compileExample(outDir) {
  const tsc = path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tsc, '-p', exampleTsconfig(outDir)], { stdio: 'pipe' });
}

function writePackageJson(dir) {
  const manifest = {
    name: '@example/pages-file',
    version: '1.0.0',
    type: 'module',
    exports: { '.': './examples/minimal-source-plugin.js' },
  };
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
}

const PAGES = [
  { name: 'intro', title: 'Intro', body: 'Hello.' },
  { name: 'more', title: 'More', body: 'More text.' },
  // Titles that plain YAML would misread: a mapping, a boolean, a comment.
  { name: 'basics', title: 'Intro: basics', body: 'Text.' },
  { name: 'flags', title: 'true', body: 'Hello # world' },
  { name: 'hash', title: 'Part # 2', body: 'More.' },
];

function writePages(file, revision, pages) {
  writeFileSync(file, JSON.stringify({ revision, pages }));
}

// One upstream file with the kit's hooks: a change during a fetch, an empty file, a missing file.
function pagesFixture(dir) {
  const file = path.join(dir, 'pages.json');
  writePages(file, 'r1', PAGES);
  return {
    source: { id: 'pages', owns: ['/'], settings: { file } },
    change: async () =>
      writePages(
        file,
        'r2',
        PAGES.map((page) => ({ ...page, body: `${page.body} Changed.` })),
      ),
    makeEmpty: async () => writePages(file, 'r3', []),
    makeUnavailable: async () => rmSync(file, { force: true }),
  };
}

compileExample(pluginDir);
writePackageJson(pluginDir);
const plugin = await loadPluginPackage(pluginDir);

runConformance({
  plugin,
  fixtures: {
    setup: async (dir) => pagesFixture(dir),
    invalidSettings: [
      { settings: {}, why: 'file is required' },
      { settings: { file: 42 }, why: 'file must be a string' },
    ],
  },
});
