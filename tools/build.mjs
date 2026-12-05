#!/usr/bin/env node
// `pnpm build`: clean, reproducible engine build. With --if-stale
// it does nothing when dist/ already matches the sources (used by
// `pnpm foliwake` / `pnpm test` and the other scripts).
//
// Several commands may start at once after a source change (two terminals,
// parallel scripts). So that none of them can remove or overwrite output
// another one is about to run:
//
// 1. Builds are serialized by an exclusive SQLite transaction on
//    .foliwake-build.lock. It is an operating-system file lock: a builder that
//    crashes or is killed releases it with its process, so there is no stale
//    lock to detect or break.
// 2. Inside the lock, --if-stale checks again: a command that waited for
//    another build finds dist/ current and does nothing.
// 3. tsc compiles into a fresh staging directory, Vite builds the dashboard
//    into its admin-ui/ subdirectory, the source stamp is written
//    there, and only then is the staging directory swapped in by renames.
//    dist/ therefore only ever holds a complete build with its stamp; during
//    the swap it can be missing for an instant, which launchers report as
//    "not built" — never a partial engine.
// A failed compile leaves the previous dist/ in place; its stamp no longer
// matches the sources, so launchers refuse it.
//
// R3 P1: the workspace library packages (LIBRARY_PACKAGES, src/bootstrap/stamp.js)
// are built first, in order, inside the same lock, each into its own staging
// directory that is swapped in the same way; then the engine, which resolves
// the new package declarations through the workspace links. Each output gets
// its stamp and an artifact manifest. --package-only builds or repairs the
// packages only (typecheck uses it) and never writes engine output. This
// script is the only writer of these outputs. If a later compile fails after a
// package was swapped, what was built against the previous package build keeps
// a stamp bound to it, so it is stale and refused, and the next build rebuilds it.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { DIST, LIBRARY_PACKAGES, ROOT, STAMP_FILE, currentPackageStamps, librariesStaleReason, packageDir, packageSourceHash, packageStaleReason, packageStampFor, sourceHash, staleReason, writeManifest } from '../src/bootstrap/stamp.js';

const LOCK = path.join(ROOT, '.foliwake-build.lock');
const STAGING = `${DIST}.next-${process.pid}`;
const RETIRED = `${DIST}.old-${process.pid}`;
const LOCK_TIMEOUT_MS = 10 * 60 * 1000;

// `vite build` of admin-ui/ into <staging>/admin-ui (hashed assets + manifest).
function buildDashboard() {
  const vite = path.join(path.dirname(createRequire(import.meta.url).resolve('vite/package.json')), 'bin/vite.js');
  note('dashboard');
  return spawnSync(process.execPath, [vite, 'build', '--config', path.join(ROOT, 'admin-ui/vite.config.ts'), '--outDir', path.join(STAGING, 'admin-ui'), '--emptyOutDir', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit' });
}

const ifStale = process.argv.includes('--if-stale');
const packageOnly = process.argv.includes('--package-only');
// Every library package (the app toolkits too), then the engine with the ones it runs with.
const currentReason = () => librariesStaleReason() ?? (packageOnly ? null : staleReason());
if (ifStale && currentReason() === null) process.exit(0); // fast path, no lock

// node:sqlite is experimental on Node 22; its one-line warning is not useful
// here (the engine prints the same one when it runs).
process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

// Test hooks (test/build/parallel-build.test.js), inert unless set.
const testLog = process.env.FOLIWAKE_BUILD_TEST_LOG;
const testHold = process.env.FOLIWAKE_BUILD_TEST_HOLD;
const note = (event) => {
  if (testLog) writeFileSync(testLog, `${process.pid} ${event}\n`, { flag: 'a' });
};
const waitFor = (file) => {
  while (!existsSync(file)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
};

// Leftover staging/retired directories of builders killed while holding the lock.
function removeLeftovers(dir) {
  for (const entry of readdirSync(dir)) {
    if (/^dist\.(next|old)-\d+$/.test(entry)) rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

const tsc = () => createRequire(import.meta.url).resolve('typescript/bin/tsc');

// The vendored React of `foliwake create --react` (src/vendor/react/): one minified ES module built
// from the exact-pinned react and react-dom of this engine into <staging>/vendor/react/, with React's
// MIT license next to it. create copies both into the new project's scripts/vendor/; nothing is
// downloaded at create time.
const VENDOR_REACT_DIR = 'vendor/react';
function buildVendorReact() {
  const require = createRequire(import.meta.url);
  const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js');
  const outDir = path.join(STAGING, VENDOR_REACT_DIR);
  note('vendor-react');
  const result = spawnSync(process.execPath, [vite, 'build', '--config', path.join(ROOT, 'src/vendor/react/vite.config.mjs'), '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit' });
  if (result.status === 0) copyFileSync(path.join(path.dirname(require.resolve('react/package.json')), 'LICENSE'), path.join(outDir, 'react.LICENSE.txt'));
  return result;
}

// The files of the engine's own HTML pages (sign-in, /device; src/shared/page-assets.ts): the dashboard's two
// faces with their licences and the plant mark, copied from admin-ui/src/assets into <staging>/page-assets.
const PAGE_ASSETS_DIR = 'page-assets';
const PAGE_ASSETS = [
  'fonts/newsreader-latin-opsz-normal.woff2',
  'fonts/newsreader.LICENSE.txt',
  'fonts/schibsted-grotesk-latin-wght-normal.woff2',
  'fonts/schibsted-grotesk.LICENSE.txt',
  'foliwake-mark-on-light.svg',
  'foliwake-mark-on-dark.svg',
];
function copyPageAssets() {
  const outDir = path.join(STAGING, PAGE_ASSETS_DIR);
  mkdirSync(outDir, { recursive: true });
  for (const file of PAGE_ASSETS) {
    copyFileSync(path.join(ROOT, 'admin-ui/src/assets', file), path.join(outDir, path.basename(file)));
  }
}

// One library package: compiled into <package>/dist.next-<pid>, stamped, manifested, swapped in.
function buildPackage(library) {
  const dir = packageDir(library);
  if (dir === null) {
    console.error(`Foliwake: the ${library.label} ${library.name} is not installed (run \`pnpm install\`); nothing was built.`);
    return 1;
  }
  removeLeftovers(dir);
  const staging = path.join(dir, `dist.next-${process.pid}`);
  const retired = path.join(dir, `dist.old-${process.pid}`);
  const live = path.join(dir, 'dist');
  const inputHash = packageSourceHash(library);
  note(`package-compiling ${library.name}`);
  const result = spawnSync(process.execPath, [tsc(), '-p', path.join(dir, 'tsconfig.json'), '--outDir', staging], { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    rmSync(staging, { recursive: true, force: true });
    console.error(`Foliwake: the ${library.label} build failed; nothing was run.`);
    return result.status ?? 1;
  }
  writeFileSync(path.join(staging, STAMP_FILE), `${packageStampFor(library, inputHash)}\n`);
  writeManifest(staging);
  note('package-compiled');
  if (existsSync(live)) renameSync(live, retired);
  renameSync(staging, live);
  rmSync(retired, { recursive: true, force: true });
  note('package-swapped');
  return 0;
}

// The engine and the dashboard: compiled into dist.next-<pid>, stamped (bound to the package builds), manifested, swapped in.
function buildEngine() {
  removeLeftovers(ROOT);
  const hash = sourceHash();
  note('compiling');
  const result = spawnSync(process.execPath, [tsc(), '-p', path.join(ROOT, 'tsconfig.json'), '--outDir', STAGING], { cwd: ROOT, stdio: 'inherit' });
  // The dashboard (admin-ui/, Vite + React) is built into the same
  // staging directory, so dist/ and dist/admin-ui are swapped in together.
  const ui = result.status === 0 && existsSync(path.join(ROOT, 'admin-ui/vite.config.ts')) ? buildDashboard() : { status: 0 };
  const vendor = result.status === 0 && ui.status === 0 ? buildVendorReact() : { status: 0 };
  const failed = [['engine', result], ['dashboard', ui], ['vendored React', vendor]].find(([, step]) => step.status !== 0);
  if (failed) {
    rmSync(STAGING, { recursive: true, force: true });
    console.error(`Foliwake: the ${failed[0]} build failed; nothing was run.`);
    return failed[1].status ?? 1;
  }
  mkdirSync(STAGING, { recursive: true });
  // With the dashboard: its faces and mark are the pages' (a build without admin-ui/ has neither).
  if (existsSync(path.join(ROOT, 'admin-ui/vite.config.ts'))) copyPageAssets();
  writeFileSync(path.join(STAGING, STAMP_FILE), `${hash} ${currentPackageStamps()}\n`);
  writeManifest(STAGING);
  note('compiled');
  if (testHold) waitFor(testHold);
  if (existsSync(DIST)) renameSync(DIST, RETIRED);
  renameSync(STAGING, DIST);
  rmSync(RETIRED, { recursive: true, force: true });
  note('swapped');
  return 0;
}

// Builds the library packages that need it, stopping at the first failure.
function buildLibraries() {
  for (const library of LIBRARY_PACKAGES) {
    const needsBuild = !ifStale || packageStaleReason(library) !== null;
    if (!needsBuild) continue;
    const status = buildPackage(library);
    if (status !== 0) return status;
  }
  return 0;
}

const lock = new DatabaseSync(LOCK);
lock.exec(`PRAGMA busy_timeout = ${LOCK_TIMEOUT_MS}`);
note('waiting');
lock.exec('BEGIN EXCLUSIVE'); // blocks until no other build holds the lock
note('locked');
let status = 0;
try {
  if (ifStale && currentReason() === null) {
    note('current');
  } else {
    // The library packages first, in order: each compiles against the declarations of those before it.
    status = buildLibraries();
    if (status === 0 && !packageOnly && (!ifStale || staleReason() !== null)) status = buildEngine();
  }
} finally {
  lock.exec('COMMIT');
  lock.close();
}
process.exit(status);
