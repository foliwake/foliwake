// A disposable copy of the project for tests that run real builds (test/build/parallel-build.test.js,
// build-manifest.test.js), so the dist/ the rest of the suite imports is never touched.
//
// The workspace library packages are copied too, and the copy gets its OWN node_modules: a directory of
// per-entry links to the original node_modules, except those packages, which link to the copy's. Builds in
// the copy therefore read and write only the copies' package output, never the original worktree's.
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PROJECT_ROOT } from '../integration/helpers.js';

export const STORAGE_PACKAGE = '@foliwake/versioned-repository';
// The workspace libraries, by the name node_modules/@foliwake links them under.
const LIBRARY_PACKAGE_DIRS = {
  'plugin-api': 'packages/plugin-api',
  // The shipped TypeScript connectors (CONNECTOR_PACKAGES): engine builds compile them too.
  'google-docs': 'plugins/google-docs',
  'git-markdown': 'plugins/git-markdown',
  drupal: 'plugins/drupal',
  'google-drive-markdown': 'plugins/google-drive-markdown',
  'versioned-repository': 'packages/versioned-repository',
  eligibility: 'packages/eligibility',
  'release-formats': 'packages/release-formats',
  origin: 'packages/origin',
  'indexed-file': 'packages/indexed-file',
  'tabular-core': 'packages/tabular-core',
};

// node_modules of `original` relinked into `copy`: every entry links to the original, except the
// @foliwake scope, whose library packages link to the copies.
async function relink(original, copy, dir) {
  await mkdir(copy);
  const [scope] = STORAGE_PACKAGE.split('/');
  for (const entry of await readdir(original)) {
    if (entry !== scope) {
      await symlink(path.join(original, entry), path.join(copy, entry));
      continue;
    }
    await mkdir(path.join(copy, scope));
    for (const scoped of await readdir(path.join(original, scope))) {
      const copiedDir = Object.hasOwn(LIBRARY_PACKAGE_DIRS, scoped) ? path.join(dir, LIBRARY_PACKAGE_DIRS[scoped]) : null;
      await symlink(copiedDir ?? path.join(original, scope, scoped), path.join(copy, scope, scoped));
    }
  }
}

/** Copies `parts` (plus the library packages) into a new temporary directory and relinks node_modules. */
export async function copyProject(prefix, parts = ['src', 'tools', 'tsconfig.json', 'package.json']) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  for (const part of parts) await cp(path.join(PROJECT_ROOT, part), path.join(dir, part), { recursive: true });
  // The packages' sources only: their build output is produced in the copy.
  for (const packageDir of Object.values(LIBRARY_PACKAGE_DIRS)) {
    await cp(path.join(PROJECT_ROOT, packageDir), path.join(dir, packageDir), {
      recursive: true,
      filter: (src) => !/[/\\](dist|dist\.(next|old)-\d+|node_modules)$/.test(src),
    });
  }
  await relink(path.join(PROJECT_ROOT, 'node_modules'), path.join(dir, 'node_modules'), dir);
  // A package's own dependencies (React, Next types of the app packages), relinked the same way.
  for (const packageDir of Object.values(LIBRARY_PACKAGE_DIRS)) {
    const own = path.join(PROJECT_ROOT, packageDir, 'node_modules');
    if (existsSync(own)) await relink(own, path.join(dir, packageDir, 'node_modules'), dir);
  }
  return dir;
}
