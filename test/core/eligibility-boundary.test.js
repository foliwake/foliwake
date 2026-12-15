// The architecture guard of `@foliwake/eligibility` (design §18.4): the index lives in one package with five
// entries, the hosts reach it through one adapter each, and no index logic exists outside it. The guard works
// on the resolved import graph (import-graph.js), so an edge is judged by the file it lands on, whatever route
// it took. It fails on any edge into or out of the package that the lists below do not allow.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { ROOT, lineCount } from './code-shape.js';
import { reachableFrom, resolvedEdgesOf, sourceFiles } from './import-graph.js';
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
/** Index logic outside the package, in production code: the piece key prefix and the format's functions. */
const BANNED = [
  /eligibility\\?\/sha256\\?\//,
  /\b(parseRoot|parseShard|mergeEligibilityIndex|buildEligibilityIndex|holdShard)\b/,
];

const PRODUCTION_DIRS = ['src', 'admin-ui/src', ...sourceDirsUnder('packages'), ...sourceDirsUnder('plugins')];
const PRODUCTION = PRODUCTION_DIRS.flatMap(sourceFiles);
const ROOTS = PRODUCTION.filter((file) => !file.startsWith(BENCH_SRC));
const edgeCache = new Map();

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
const landsInPackage = (edge) => edge.to?.kind === 'file' && edge.to.file.startsWith(PACKAGE_DIR);
const where = (file, edge) => `${file}:${edge.line} (${edge.specifier ?? edge.expression})`;

/** An edge from outside the package into it: only by the package name, an exported entry, from an allowed file. */
function checkEntryEdge(file, edge, allowed) {
  const isEntry = edge.to.package === PACKAGE && edge.to.viaExports && SUBPATHS.includes(edge.to.subpath);
  assert.ok(isEntry, `${where(file, edge)}: lands inside the package by another route than its entries`);
  assert.ok(allowed.includes(edge.to.subpath), `${where(file, edge)}: may import only ${allowed.join(', ')}`);
  if (file !== BROKER_ADAPTER) return;
  const names = edge.names === null ? null : [...edge.names].sort();
  assert.deepEqual(names, BROKER_SYMBOLS, `${where(file, edge)}: the broker takes exactly ${BROKER_SYMBOLS}`);
}

function entriesAllowedTo(file) {
  if (Object.hasOwn(ADAPTERS, file)) return ADAPTERS[file];
  if (Object.hasOwn(LAUNCHERS, file)) return LAUNCHERS[file];
  const isTest = file.startsWith('test/') || file.startsWith(`${PACKAGE_DIR}test/`);
  return isTest ? TEST_ENTRIES : [];
}

/** An edge of the package's own code: its own files (never `./bench` from production), canonical, nothing else. */
function checkPackageEdge(file, edge) {
  const isBench = file.startsWith(BENCH_SRC);
  if (edge.to.kind === 'builtin') {
    assert.ok(isBench, `${where(file, edge)}: no Node module in the package's production code`);
    return;
  }
  assert.equal(edge.to.kind, 'file', `${where(file, edge)}: the package depends on nothing outside the workspace`);
  const target = edge.to.file;
  const isOwn = target.startsWith(PACKAGE_SRC) && !edge.to.package;
  assert.ok(isOwn || target === CANONICAL, `${where(file, edge)}: the package may import only canonical`);
  assert.ok(isBench || !target.startsWith(BENCH_SRC), `${where(file, edge)}: production code reaches ./bench`);
}

function checkFileEdges(file) {
  for (const edge of edgesOf(file)) {
    if (edge.to === null) continue;
    if (file.startsWith(PACKAGE_SRC)) checkPackageEdge(file, edge);
    else if (landsInPackage(edge)) checkEntryEdge(file, edge, entriesAllowedTo(file));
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

test('the production graph, from every host, never reaches ./bench', () => {
  const reached = reachableFrom(ROOTS, edgesOf);
  const bench = [...reached].filter((file) => file.startsWith(BENCH_SRC));
  assert.deepEqual(bench, [], 'production code reaches the benchmark internals');
});

/** Every computed import of the files the graph reaches, as `file` and the specifier expression. */
function computedImports(reached) {
  const found = [];
  for (const file of reached) {
    for (const edge of edgesOf(file)) {
      if (edge.specifier === null) found.push({ file, line: edge.line, expression: edge.expression });
    }
  }
  return found;
}

const sameLoader = (found, exception) => found.file === exception.file && found.expression === exception.expression;

test('a dynamic import or require is a string literal, apart from the audited loaders, each matched', () => {
  const found = computedImports(reachableFrom(ROOTS, edgesOf));
  for (const entry of found) {
    const isAudited = COMPUTED_IMPORT_EXCEPTIONS.some((exception) => sameLoader(entry, exception));
    assert.ok(isAudited, `${entry.file}:${entry.line} imports a computed specifier (${entry.expression})`);
  }
  for (const exception of COMPUTED_IMPORT_EXCEPTIONS) {
    const matched = found.some((entry) => sameLoader(entry, exception));
    assert.ok(matched, `the exception for ${exception.file} (${exception.expression}) matches nothing: remove it`);
    checkExceptionTarget(exception);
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
