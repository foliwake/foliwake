#!/usr/bin/env node
// `pnpm typecheck`: the strict type check of every TypeScript project in the repository, no output.
// The library packages are built first (declarations the engine resolves), then each project is
// checked in order; the first failure stops the run with its exit status.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSC = createRequire(import.meta.url).resolve('typescript/bin/tsc');

// [tsconfig, extra tsc arguments]: projects that emit are checked with --noEmit.
const PROJECTS = [
  ['packages/versioned-repository/tsconfig.json', ['--noEmit']],
  ['packages/eligibility/tsconfig.json', ['--noEmit']],
  ['packages/eligibility/test/tsconfig.json', []],
  ['packages/release-formats/tsconfig.json', ['--noEmit']],
  ['packages/origin/tsconfig.json', ['--noEmit']],
  ['packages/plugin-api/tsconfig.json', ['--noEmit']],
  ['packages/plugin-api/tsconfig.examples.json', []],
  ['packages/indexed-file/tsconfig.json', ['--noEmit']],
  ['packages/tabular-core/tsconfig.json', ['--noEmit']],
  ['tsconfig.json', ['--noEmit']],
  ['tsconfig.types.json', []],
  ['admin-ui/tsconfig.json', []],
  ['admin-ui/tsconfig.node.json', []],
];

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  return result.status ?? 1;
}

function typecheck() {
  const built = run([path.join(ROOT, 'tools/build.mjs'), '--if-stale', '--package-only']);
  if (built !== 0) return built;
  for (const [project, extra] of PROJECTS) {
    const status = run([TSC, '-p', project, ...extra]);
    if (status !== 0) return status;
  }
  return 0;
}

process.exit(typecheck());
