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
    for (const { fileName: spec } of ts.preProcessFile(await readFile(file, 'utf8'), true, true).importedFiles) {
      if (spec.startsWith('.')) {
        if (!path.resolve(path.dirname(file), spec).startsWith(SRC + path.sep)) offending.push(`${rel} → ${spec} (outside the package)`);
      } else if (spec.startsWith('node:') ? !isBuiltin(spec) : !declared.has(spec)) {
        offending.push(`${rel} → ${spec}`);
      } else if (ONLY_IN[spec] && ONLY_IN[spec] !== rel) {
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
  assert.deepEqual(seen.filter((url) => /aws4fetch|\/store\/s3\.js$|^node:sqlite$|\/store\/filesystem\.js$/.test(url)), []);
});

test('the package typechecks on its own', () => {
  execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'node_modules/typescript/bin/tsc'), '-p', path.join(PACKAGE, 'tsconfig.json'), '--noEmit'], { stdio: 'pipe' });
});
