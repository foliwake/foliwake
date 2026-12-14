// R3 P1 (plan §4 P1): the storage package is a library. Its sources import only themselves, Node
// built-ins and the dependencies its package.json declares (none in P1; aws4fetch for ./store/s3 from
// P2; node:sqlite only in ./store/filesystem from P4), never the application. It typechecks alone.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import ts from 'typescript';

import { PROJECT_ROOT } from '../integration/helpers.js';

const PACKAGE = path.join(PROJECT_ROOT, 'packages/versioned-repository');
const SRC = path.join(PACKAGE, 'src');
// A declared dependency may be imported only by the adapter whose subpath needs it (D1), so
// importing ./store never loads aws4fetch.
const ONLY_IN = { aws4fetch: 'store/s3.ts', 'node:sqlite': 'store/filesystem.ts' };
// The filesystem store is split into modules (store/filesystem-*.ts: schema, reads, chunks, streamed puts) that take
// the database store/filesystem.ts opened. They name its types only (`import type`, erased when built), so node:sqlite
// is still loaded by store/filesystem.ts alone, and only through the ./store/filesystem subpath (checked below).
const TYPES_IN = { 'node:sqlite': /^store\/filesystem(-[a-z-]+)?\.ts$/ };

// The specifiers a source imports only as types: every import of them is an `import type` declaration.
function typeOnlyImports(text, imported) {
  const source = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest);
  const typeOnly = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause?.isTypeOnly) continue;
    const spec = statement.moduleSpecifier.text;
    typeOnly.set(spec, (typeOnly.get(spec) ?? 0) + 1);
  }
  const all = new Map();
  for (const spec of imported) all.set(spec, (all.get(spec) ?? 0) + 1);
  return new Set([...typeOnly].filter(([spec, count]) => all.get(spec) === count).map(([spec]) => spec));
}

// Whether a source may import `spec` as it does: anywhere when no rule names it; else in the one adapter, or as
// types only where TYPES_IN allows it.
function mayImport(rel, spec, typeOnly) {
  if (!ONLY_IN[spec] || ONLY_IN[spec] === rel) return true;
  return typeOnly.has(spec) && (TYPES_IN[spec]?.test(rel) ?? false);
}

async function sources(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(file)));
    else if (entry.name.endsWith('.ts')) out.push(file);
  }
  return out;
}

test('package sources import only package files, Node built-ins and declared dependencies', async () => {
  const manifest = JSON.parse(await readFile(path.join(PACKAGE, 'package.json'), 'utf8'));
  const declared = new Set(Object.keys(manifest.dependencies ?? {}));
  const offending = [];
  for (const file of await sources(SRC)) {
    const rel = path.relative(SRC, file);
    const text = await readFile(file, 'utf8');
    const imported = ts.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName);
    const typeOnly = typeOnlyImports(text, imported);
    for (const spec of imported) {
      if (spec.startsWith('.')) {
        if (!path.resolve(path.dirname(file), spec).startsWith(SRC + path.sep)) offending.push(`${rel} → ${spec} (outside the package)`);
      } else if (spec.startsWith('node:') ? !isBuiltin(spec) : !declared.has(spec)) {
        offending.push(`${rel} → ${spec}`);
      } else if (!mayImport(rel, spec, typeOnly)) {
        offending.push(`${rel} → ${spec} (only ${ONLY_IN[spec]})`);
      }
    }
  }
  assert.deepEqual(offending, []);
});

test('aws4fetch is declared and the S3 adapter is the only file that imports it', async () => {
  const manifest = JSON.parse(await readFile(path.join(PACKAGE, 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies?.aws4fetch, '1.0.20');
  assert.match(await readFile(path.join(SRC, ONLY_IN.aws4fetch), 'utf8'), /from 'aws4fetch'/);
});

test('importing ./store does not load the S3 or filesystem adapters, aws4fetch or node:sqlite', () => {
  // A fresh process records every module URL resolved while importing the subpath.
  const script = `
    import { registerHooks } from 'node:module';
    const seen = [];
    registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); seen.push(r.url); return r; } });
    await import('@foliwake/versioned-repository/store');
    console.log(JSON.stringify(seen));
  `;
  const seen = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: PROJECT_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }).toString());
  assert.ok(seen.some((url) => url.endsWith('/dist/store/memory.js')), 'the hook saw the store modules');
  const adapters = /aws4fetch|\/store\/s3\.js$|^node:sqlite$|\/store\/filesystem(-[a-z-]+)?\.js$/;
  assert.deepEqual(seen.filter((url) => adapters.test(url)), []);
});

test('the package typechecks on its own', () => {
  execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'node_modules/typescript/bin/tsc'), '-p', path.join(PACKAGE, 'tsconfig.json'), '--noEmit'], { stdio: 'pipe' });
});
