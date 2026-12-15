// The audited loaders of the engine: the only dynamic imports whose specifier is not a string literal (design
// §18.4). Each is matched by its file and the exact specifier expression, with why it loads by a computed name
// and the restriction on what it can load. The guard checks the restriction where it can; the loader enforces
// it at run time. None of them can reach `packages/eligibility`. A new computed import anywhere else fails.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { ROOT } from './code-shape.js';
import { resolveEdge } from './import-graph.js';

const PACKAGE_DIR = 'packages/eligibility/';

/**
 * A connector module of a fixed name, typed through a `string` variable so that the engine's compile does not
 * resolve the connector, which is built after the engine against its declarations. The guard reads the name
 * from the variable's initializer and resolves it.
 */
function fixedConnector(file, name, why) {
  return { file, expression: 'specifier', why, restriction: { kind: 'fixed', name } };
}

export const COMPUTED_IMPORT_EXCEPTIONS = [
  {
    file: 'src/bootstrap/launch.js',
    expression: 'pathToFileURL(path.join(DIST, relative)).href',
    why: 'the launchers load the built engine module a command names, after its freshness check',
    restriction: { kind: 'under', variable: 'DIST', dir: 'dist/' },
  },
  {
    file: 'src/sources/registry-packages.ts',
    expression: 'pathToFileURL(resolved).href',
    why: 'a content-source plugin package named in the plugin registry',
    restriction: { kind: 'plugin-entry' },
  },
  fixedConnector('src/sources/art-pull.ts', '@foliwake/git-markdown/art-tree', 'the art tree of git-markdown'),
  fixedConnector(
    'src/sources/docs-migration/check.ts',
    '@foliwake/google-drive-markdown/doc-check',
    'the document check of google-drive-markdown',
  ),
  fixedConnector('src/sources/docs-migration/versions.ts', '@foliwake/google-docs/blocks', 'the Docs converter'),
];

const textOf = (file) => readFileSync(path.join(ROOT, file), 'utf8');

/** A fixed connector: the variable holds one literal name, and that name lands outside the package. */
function checkFixed(exception) {
  const declaration = `const specifier: string = '${exception.restriction.name}';`;
  assert.ok(textOf(exception.file).includes(declaration), `${exception.file}: the specifier is not ${declaration}`);
  const target = resolveEdge(exception.file, exception.restriction.name);
  assert.equal(target.kind, 'file', `${exception.restriction.name} is not a workspace module`);
  assert.ok(!target.file.startsWith(PACKAGE_DIR), `${exception.file} loads from the eligibility package`);
}

/** A loader under a directory: the variable it joins to is that directory, outside the package. */
function checkUnder(exception) {
  const { variable, dir } = exception.restriction;
  assert.match(
    textOf('src/bootstrap/stamp.js'),
    new RegExp(`export const ${variable} = path\\.join\\(ROOT, '${dir.slice(0, -1)}'\\)`),
  );
  assert.ok(!dir.startsWith(PACKAGE_DIR), `${exception.file} loads from the eligibility package`);
}

/** A registry plugin: the loader refuses an entry outside the plugin's own package directory. */
function checkPluginEntry(exception) {
  const refusal = 'has no ESM entry inside the package';
  assert.ok(textOf(exception.file).includes(refusal), `${exception.file}: the entry is no longer held to its package`);
}

const RESTRICTIONS = { fixed: checkFixed, under: checkUnder, 'plugin-entry': checkPluginEntry };

/** Checks what an exception can load, as far as the guard can see it. */
export function checkExceptionTarget(exception) {
  RESTRICTIONS[exception.restriction.kind](exception);
}
