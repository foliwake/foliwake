// The architecture guard of `@foliwake/eligibility` (design §18.4): the index lives in one package with five
// entries, the hosts reach it through one adapter each, and no index logic exists outside it. The guard works
// on the resolved import graph (import-graph.js), so an edge is judged by the file it lands on, whatever route
// it took. It fails on any edge into or out of the package that the lists below do not allow.
//
// Its purpose is to stop accidental imports across the package boundary in code that people review. It is not a
// sandbox: code written to hide an import from it (a name put together at run time, `eval`) can do so, and
// review is what stops that. A loader it cannot read is refused rather than followed by one more special case.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { ROOT, lineCount } from './code-shape.js';
import { pathToFileURL } from 'node:url';

import {
  edgesOfText,
  reachableFrom,
  resolveEdge,
  resolveEdgeOf,
  resolvedEdgesOf,
  sourceFiles,
} from './import-graph.js';
import { loaderViolation } from './import-loaders.js';
import { COMPUTED_IMPORT_EXCEPTIONS, checkExceptionTarget } from './eligibility-loaders.js';

const PACKAGE = '@foliwake/eligibility';
const PACKAGE_DIR = 'packages/eligibility/';
const PACKAGE_SRC = 'packages/eligibility/src/';
const BENCH_SRC = 'packages/eligibility/src/bench/';
const CANONICAL = 'packages/versioned-repository/src/canonical.ts';
const SUBPATHS = ['.', './writer', './reader', './verify', './bench'];

/** The adapters, one file per host (§18.3), and the entries each may import. */
const ADAPTERS = {
  'src/publish/eligibility-adapter.ts': ['.', './writer'],
  'packages/origin/src/eligibility-adapter.ts': ['.', './reader'],
  'packages/origin/src/eligibility-broker.ts': ['.'],
  'src/cli/commands/eligibility/verify.ts': ['.', './verify'],
  'src/operations/eligibility-inspect.ts': ['.', './verify'],
};
/** The broker's adapter takes exactly these symbols, by name. */
const BROKER_ADAPTER = 'packages/origin/src/eligibility-broker.ts';
const BROKER_SYMBOLS = ['ELIGIBILITY_KEY', 'ELIGIBILITY_LIMITS'];
/** The benchmark launchers: the only importers of `./bench`. */
const LAUNCHERS = {
  'tools/perf/eligibility-peak.mjs': ['./bench'],
  'tools/perf/eligibility-sizes.mjs': ['./bench'],
};
const TEST_ENTRIES = ['.', './writer', './reader', './verify'];
const ADAPTER_MAX_LINES = 200;
/** Functions of `.` whose names other modules use for their own, unrelated checks: not index logic. */
const GENERIC_NAMES = ['isChannel', 'isDigest'];
/** Index logic outside the package, in production code: the piece key prefix and every function of `.`. */
const BANNED = [/eligibility\\?\/sha256\\?\//, new RegExp(`\\b(${(await formatFunctions()).join('|')})\\b`)];

const PRODUCTION_DIRS = ['src', 'admin-ui/src', ...sourceDirsUnder('packages'), ...sourceDirsUnder('plugins')];
const PRODUCTION = PRODUCTION_DIRS.flatMap(sourceFiles);
const ROOTS = PRODUCTION.filter((file) => !file.startsWith(BENCH_SRC));
const edgeCache = new Map();

/** The functions the package's main entry exports, generic names aside. */
async function formatFunctions() {
  const entry = await import(PACKAGE);
  const names = Object.keys(entry).filter((name) => typeof entry[name] === 'function');
  assert.ok(names.includes('parseRoot') && names.includes('holdShard'), 'the main entry exports the format');
  return names.filter((name) => !GENERIC_NAMES.includes(name)).sort();
}

/** The `src` directories of the workspace packages under `parent`. */
function sourceDirsUnder(parent) {
  const dirs = sourceFiles(parent).map((file) => file.split('/').slice(0, 3).join('/'));
  return [...new Set(dirs)].filter((dir) => dir.endsWith('/src'));
}

function edgesOf(file) {
  if (!edgeCache.has(file)) edgeCache.set(file, resolvedEdgesOf(file));
  return edgeCache.get(file);
}

const isProduction = (file) => PRODUCTION.includes(file);
const where = (file, edge) => `${file}:${edge.line} (${edge.specifier ?? edge.expression})`;

/** Why an edge from outside the package into it is not allowed; null when it is. */
function entryViolation(file, edge, allowed) {
  const isEntry = edge.to.package === PACKAGE && edge.to.viaExports && SUBPATHS.includes(edge.to.subpath);
  if (!isEntry) return 'lands inside the package by another route than its entries';
  if (!allowed.includes(edge.to.subpath)) return `may import only ${allowed.join(', ') || 'nothing of the package'}`;
  if (file !== BROKER_ADAPTER) return null;
  const names = edge.names === null ? null : [...edge.names].sort().join();
  return names === BROKER_SYMBOLS.join() ? null : `the broker takes exactly ${BROKER_SYMBOLS}`;
}

function entriesAllowedTo(file) {
  if (Object.hasOwn(ADAPTERS, file)) return ADAPTERS[file];
  if (Object.hasOwn(LAUNCHERS, file)) return LAUNCHERS[file];
  const isTest = file.startsWith('test/') || file.startsWith(`${PACKAGE_DIR}test/`);
  return isTest ? TEST_ENTRIES : [];
}

/** Why an edge of the package's own code is not allowed: own files (never ./bench from production), canonical. */
function packageEdgeViolation(file, edge) {
  const isBench = file.startsWith(BENCH_SRC);
  if (edge.to.kind === 'builtin') return isBench ? null : "no Node module in the package's production code";
  if (edge.to.kind !== 'file') return 'the package depends on nothing outside the workspace';
  const target = edge.to.file;
  const isOwn = target.startsWith(PACKAGE_SRC) && !edge.to.package;
  if (!isOwn && target !== CANONICAL) return 'the package may import only canonical';
  return isBench || !target.startsWith(BENCH_SRC) ? null : 'production code reaches ./bench';
}

const isTestFile = (file) => file.startsWith('test/') || /^(packages|plugins)\/[^/]+\/test\//.test(file);
const landsInPackage = (edge) => edge.to.kind === 'file' && edge.to.file.startsWith(PACKAGE_DIR);

/**
 * Why an edge of a file production code runs is not allowed, wherever that file is: no refused loader, no URL
 * that is not a file, no test file, the package's own rules inside it, and outside it only an adapter's entries.
 */
function productionEdgeViolation(file, edge) {
  if (edge.to === null) return null;
  if (edge.to.kind === 'url') return 'imports a URL that is not a file';
  const loader = loaderViolation(edge, true);
  if (loader !== null) return loader;
  if (edge.to.kind === 'file' && isTestFile(edge.to.file)) return 'production code imports a test file';
  if (file.startsWith(PACKAGE_SRC)) return packageEdgeViolation(file, edge);
  return landsInPackage(edge) ? entryViolation(file, edge, ADAPTERS[file] ?? []) : null;
}

/** Why one resolved edge of `file` is not allowed; null when it is. Computed edges are judged elsewhere. */
export function edgeViolation(file, edge) {
  if (edge.to === null) return null;
  if (isProduction(file)) return productionEdgeViolation(file, edge);
  const loader = loaderViolation(edge, false);
  if (loader !== null) return loader;
  return landsInPackage(edge) ? entryViolation(file, edge, entriesAllowedTo(file)) : null;
}

function checkFileEdges(file) {
  for (const edge of edgesOf(file)) {
    const violation = edgeViolation(file, edge);
    assert.equal(violation, null, `${where(file, edge)}: ${violation}`);
  }
}

test('the package exports exactly its five entries, and its manifest names one dependency', () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, PACKAGE_DIR, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.exports), [...SUBPATHS, './package.json']);
  assert.deepEqual(manifest.dependencies, { '@foliwake/versioned-repository': 'workspace:*' });
});

test('every edge of production code, tools and tests into or out of the package is one the design allows', () => {
  const files = [...PRODUCTION, ...sourceFiles('tools'), ...sourceFiles('test'), ...sourceFiles(`${PACKAGE_DIR}test`)];
  for (const file of files) checkFileEdges(file);
});

/** Routes into the package through the workspace link under node_modules, relative or into its dist/. */
const LINKED_ROUTES = [
  ['src/bootstrap/launch.js', '../../node_modules/@foliwake/eligibility/dist/bench/index.js'],
  ['src/bootstrap/launch.js', '../../node_modules/@foliwake/eligibility/dist/index.js'],
  ['packages/origin/src/eligibility-broker.ts', '../node_modules/@foliwake/eligibility/dist/index.js'],
  ['packages/origin/src/eligibility-broker.ts', '../../eligibility/src/index.js'],
  ['packages/eligibility/src/format/format.ts', '../../../../node_modules/@foliwake/eligibility/dist/bench/index.js'],
];

test('a route through the workspace link lands on the package itself, and is refused there', () => {
  for (const [file, specifier] of LINKED_ROUTES) {
    const to = resolveEdge(file, specifier);
    assert.ok(to.file.startsWith(PACKAGE_SRC), `${specifier} from ${file} resolves to ${to.file}`);
    assert.notEqual(edgeViolation(file, { to, names: null }), null, `${specifier} from ${file} is refused`);
  }
});

/** Spellings of a route into the package that Node resolves as the path they encode. */
const ENCODED_ROUTES = [
  ['src/bootstrap/launch.js', '../../packages/%65ligibility/dist/bench/index.js'],
  ['src/bootstrap/launch.js', '../../packages/eligibility/src/bench/index.ts?query#hash'],
  ['src/bootstrap/launch.js', pathToFileURL(path.join(ROOT, 'packages/eligibility/dist/bench/index.js')).href],
  ['src/bootstrap/launch.js', pathToFileURL(path.join(ROOT, 'packages/eligibility/dist/index.js')).href],
];

test('an encoded path or a file URL lands on the package itself, and is refused there', () => {
  for (const [file, specifier] of ENCODED_ROUTES) {
    const to = resolveEdge(file, specifier);
    assert.ok(to.file?.startsWith(PACKAGE_SRC), `${specifier} from ${file} resolves to ${JSON.stringify(to)}`);
    assert.notEqual(edgeViolation(file, { to, names: null }), null, `${specifier} from ${file} is refused`);
  }
});

test('a URL that is not a file is refused in production code', () => {
  for (const specifier of ['data:text/javascript,export default 1', 'https://example.test/x.js']) {
    const to = resolveEdge('src/bootstrap/launch.js', specifier);
    assert.notEqual(edgeViolation('src/bootstrap/launch.js', { to, names: null }), null, specifier);
  }
});

test('production code imports no test file: a helper cannot carry a test exemption into production', () => {
  const to = resolveEdge('src/bootstrap/launch.js', '../../test/eligibility-index/helpers.js');
  assert.notEqual(edgeViolation('src/bootstrap/launch.js', { to, names: null }), null);
});

test('a file the production graph reaches is held to production rules, whatever its directory', () => {
  const reached = reachableFrom(ROOTS, edgesOf);
  for (const file of [...reached].filter((reachedFile) => !isProduction(reachedFile))) {
    for (const edge of edgesOf(file)) {
      const violation = productionEdgeViolation(file, edge);
      assert.equal(violation, null, `${where(file, edge)}: reached from production, ${violation}`);
    }
  }
});

/** Every violation `text` would have as the source of `file`. */
function violationsOfText(file, text) {
  const edges = edgesOfText(file, text).map((edge) => ({ ...edge, to: resolveEdgeOf(file, edge) }));
  return edges.map((edge) => edgeViolation(file, edge)).filter((violation) => violation !== null);
}

const LAUNCHER = 'src/bootstrap/launch.js';
const A_TEST = 'test/eligibility-index/build.test.js';
const A_TOOL = 'tools/perf/speed-bench.mjs';
const MADE = "import { createRequire } from 'node:module';\n";
const BENCH = '@foliwake/eligibility/bench';
const OTHER_ROUTE = 'lands inside the package by another route than its entries';
const UNKNOWN_BASE = 'loads through a require whose base cannot be told';
const notImportable = (name) => `may not import ${name} from node:module`;
const UNFOLLOWED = /^uses a loader the guard does not follow: .*createRequire/;

test('a made require that loads ./bench is refused as any import of it, in production, tests and tools', () => {
  const loaders = [
    `${MADE}createRequire(import.meta.url)('${BENCH}');`,
    `import { createRequire as made } from 'node:module';\nmade(import.meta.url)('${BENCH}');`,
    `${MADE}const load = createRequire(import.meta.url);\nload('${BENCH}');`,
    `${MADE}const require = createRequire(import.meta.url);\nrequire('${BENCH}', {});`,
  ];
  for (const text of loaders) {
    assert.deepEqual(violationsOfText(LAUNCHER, text), ['may import only nothing of the package'], text);
    assert.deepEqual(violationsOfText(A_TOOL, text), ['may import only nothing of the package'], text);
    assert.deepEqual(violationsOfText(A_TEST, text), [`may import only ${TEST_ENTRIES.join(', ')}`], text);
  }
});

test('a loader the guard does not follow is refused in every file it scans, tests and tools too', () => {
  const namespace = `import * as node from 'node:module';\nnode.createRequire(import.meta.url)('${BENCH}');`;
  const reassigned = `${MADE}let load = createRequire(import.meta.url);\nload('${BENCH}');`;
  for (const file of [LAUNCHER, A_TEST, A_TOOL]) {
    const [whole, use, ...rest] = violationsOfText(file, namespace);
    assert.equal(whole, notImportable('the whole module'), file);
    assert.match(use, UNFOLLOWED, file);
    assert.deepEqual(rest, [], file);
    const [unfollowed, ...others] = violationsOfText(file, reassigned);
    assert.match(unfollowed, UNFOLLOWED, file);
    assert.deepEqual(others, [], file);
  }
});

test("a relative load through a made require resolves against that require's base, or is refused", () => {
  const target = './packages/eligibility/dist/bench/index.js';
  const cases = [
    [
      `${MADE}const load = createRequire(new URL('../../package.json', import.meta.url));\nload('${target}');`,
      OTHER_ROUTE,
    ],
    [`${MADE}createRequire(new URL('../../', import.meta.url))('${target}');`, OTHER_ROUTE],
    [`${MADE}const base = process.cwd();\ncreateRequire(base)('${target}');`, UNKNOWN_BASE],
  ];
  for (const [text, violation] of cases) {
    for (const file of [LAUNCHER, A_TEST, A_TOOL]) assert.deepEqual(violationsOfText(file, text), [violation], text);
  }
});

test('two made requires of one name are refused: neither is taken for the other', () => {
  const text = `${MADE}function local() {
  const load = createRequire(import.meta.url);
  return load('node:path');
}
function other() {
  const load = createRequire(new URL('../../package.json', import.meta.url));
  return load('./packages/eligibility/dist/bench/index.js');
}`;
  const unfollowed = violationsOfText(LAUNCHER, text).filter((violation) => UNFOLLOWED.test(violation));
  assert.equal(unfollowed.length, 2, 'each declaration is a use of the other name');
});

test('node:module gives only the names on the list, whatever they are imported as', () => {
  const refused = [
    ["import * as node from 'node:module';", 'the whole module'],
    ["const node = await import('node:module');", 'the whole module'],
    ["const node = require('module');", 'the whole module'],
    ["export * from 'node:module';", 'the whole module'],
    ["import node from 'module';", 'default'],
    ["import { default as node } from 'node:module';", 'default'],
    ["import { Module } from 'node:module';", 'Module'],
    ["import { isBuiltin, Module as node } from 'node:module';", 'Module'],
    ["export { isBuiltin } from 'node:module';", 'isBuiltin to export it'],
  ];
  for (const [text, name] of refused) {
    for (const file of [A_TEST, A_TOOL]) {
      assert.deepEqual(violationsOfText(file, text), [notImportable(name)], `${text} in ${file}`);
    }
    assert.ok(violationsOfText(LAUNCHER, text)[0]?.startsWith('may not import '), text);
  }
});

test('production takes createRequire from node:module; tests and tools the other listed names too', () => {
  const others = "import { builtinModules, isBuiltin, register, syncBuiltinESMExports } from 'node:module';";
  assert.deepEqual(violationsOfText(LAUNCHER, MADE), []);
  assert.deepEqual(violationsOfText(A_TEST, others), []);
  assert.deepEqual(violationsOfText(LAUNCHER, others), [
    notImportable('builtinModules, isBuiltin, register, syncBuiltinESMExports'),
  ]);
});

test('an audited constant is bound only when no other binding of its name exists in the file', () => {
  const audited = "const specifier: string = '@foliwake/git-markdown/art-tree';\n";
  const shadowed = [
    `${audited}await ((specifier: string) => import(specifier))('@foliwake/eligibility/bench');`,
    `${audited}function load(specifier: string) { return import(specifier); }`,
    `${audited}{ let specifier = 'x'; await import(specifier); }`,
    `${audited}for (const specifier of ['x']) await import(specifier);`,
  ];
  for (const text of shadowed) {
    const [edge] = edgesOfText('src/sources/art-pull.ts', text).filter((found) => found.specifier === null);
    assert.equal(edge.constant, null, text);
  }
  const [plain] = edgesOfText('src/sources/art-pull.ts', `${audited}await import(specifier);`);
  assert.equal(plain.constant, '@foliwake/git-markdown/art-tree');
});

test('the production graph, from every host, never reaches ./bench', () => {
  const reached = reachableFrom(ROOTS, edgesOf);
  const bench = [...reached].filter((file) => file.startsWith(BENCH_SRC));
  assert.deepEqual(bench, [], 'production code reaches the benchmark internals');
});

/** Every computed import of `files`, with its file, line, expression and the constant it is bound to. */
function computedImports(files) {
  const found = [];
  for (const file of files) {
    for (const edge of edgesOf(file)) {
      if (edge.specifier === null) found.push({ file, ...edge });
    }
  }
  return found;
}

const sameLoader = (found, exception) => found.file === exception.file && found.expression === exception.expression;

/** The files whose computed imports are judged: all the production graph reaches, and every file of the package. */
function judgedFiles() {
  return new Set([...reachableFrom(ROOTS, edgesOf), ...sourceFiles(PACKAGE_SRC.slice(0, -1))]);
}

test('a dynamic import or require is a string literal, apart from the audited loaders, each matched', async () => {
  const found = computedImports(judgedFiles());
  for (const entry of found) {
    const isAudited = COMPUTED_IMPORT_EXCEPTIONS.some((exception) => sameLoader(entry, exception));
    assert.ok(isAudited, `${entry.file}:${entry.line} imports a computed specifier (${entry.expression})`);
  }
  for (const exception of COMPUTED_IMPORT_EXCEPTIONS) {
    const matched = found.filter((entry) => sameLoader(entry, exception));
    const where = `${exception.file} (${exception.expression})`;
    assert.equal(matched.length, 1, `the exception for ${where} must match exactly one call`);
    await checkExceptionTarget(exception, matched[0]);
  }
});

test('no index logic outside the package, in production code', () => {
  const outside = PRODUCTION.filter((file) => !file.startsWith(PACKAGE_DIR));
  for (const file of outside) {
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    for (const pattern of BANNED) {
      assert.doesNotMatch(text, pattern, `${file} holds index logic (${pattern}); it belongs in the package`);
    }
    const isIndexFile = /^eligibility-.*\.ts$/.test(path.basename(file));
    assert.ok(!isIndexFile || Object.hasOwn(ADAPTERS, file), `${file}: only the adapters are eligibility-*.ts`);
  }
});

test('the adapters stay thin', () => {
  for (const file of Object.keys(ADAPTERS).filter(isProduction)) {
    const lines = lineCount(readFileSync(path.join(ROOT, file), 'utf8'));
    assert.ok(lines <= ADAPTER_MAX_LINES, `${file} has ${lines} lines: its logic belongs in the package`);
  }
});
