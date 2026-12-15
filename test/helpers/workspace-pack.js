// Tarballs of the engine and its shipped connectors for the opt-in
// installation tests (EXPERIMENTAL tarball installation).
// The engine depends on @foliwake/{drupal,git-markdown,
// google-docs,google-drive-markdown} (`workspace:*`), so a tarball deployment needs all five
// tarballs, packed with `pnpm pack` (it rewrites `workspace:*` to the
// versions; `npm pack` leaves the literal), and, while the packages are not
// published, pnpm overrides that map the five names to the tarballs so the
// install never asks a registry for them.
//
// R3 P1: the engine also depends on the storage library
// @foliwake/versioned-repository (packages/versioned-repository), packed and
// overridden the same way; its tarball ships the built dist/ with its stamp
// and artifact manifest.
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SHIPPED_PACKAGES = ['@foliwake/drupal', '@foliwake/git-markdown', '@foliwake/google-docs', '@foliwake/google-drive-markdown'];
/** Workspace libraries the engine depends on: name → directory. */
export const LIBRARY_PACKAGES = {
  '@foliwake/plugin-api': 'packages/plugin-api',
  '@foliwake/versioned-repository': 'packages/versioned-repository',
  '@foliwake/eligibility': 'packages/eligibility',
  '@foliwake/release-formats': 'packages/release-formats',
  '@foliwake/origin': 'packages/origin',
  '@foliwake/indexed-file': 'packages/indexed-file',
  '@foliwake/tabular-core': 'packages/tabular-core',
};

// `pnpm pack` of one workspace package into its own directory (prepack builds the engine).
async function pnpmPack(cwd, dest) {
  await mkdir(dest, { recursive: true });
  await run('pnpm', ['pack', '--pack-destination', dest], { cwd, maxBuffer: 64 << 20 });
  const [file] = (await readdir(dest)).filter((f) => f.endsWith('.tgz'));
  if (!file) throw new Error(`pnpm pack wrote no tarball for ${cwd}`);
  return path.join(dest, file);
}

/** { foliwake: <tgz>, '@foliwake/drupal': <tgz>, … } under `dir`. */
export async function packWorkspace(dir) {
  const tarballs = { foliwake: await pnpmPack(REPO, path.join(dir, 'engine')) };
  for (const name of SHIPPED_PACKAGES) tarballs[name] = await pnpmPack(path.join(REPO, 'plugins', name.split('/')[1]), path.join(dir, name.split('/')[1]));
  // Packed after the engine: the engine's prepack builds the library too.
  for (const [name, packageDir] of Object.entries(LIBRARY_PACKAGES)) tarballs[name] = await pnpmPack(path.join(REPO, packageDir), path.join(dir, name.split('/')[1]));
  return tarballs;
}

/**
 * A deployment package.json depending on `names` (from `tarballs`), with
 * pnpm overrides for all four packages, then `pnpm install --offline`.
 */
export async function installDeployment(project, name, tarballs, names = ['foliwake']) {
  await mkdir(project, { recursive: true });
  const spec = Object.fromEntries(Object.entries(tarballs).map(([pkg, file]) => [pkg, `file:${file}`]));
  const dependencies = Object.fromEntries(names.map((pkg) => [pkg, spec[pkg]]));
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name, private: true, type: 'module', dependencies, pnpm: { overrides: spec } }, null, 2));
  return run('pnpm', ['install', '--offline'], { cwd: project, maxBuffer: 64 << 20 });
}

/** The packed manifest of a tarball (package/package.json). */
export async function packedManifest(tgz) {
  const { stdout } = await run('tar', ['xzOf', tgz, 'package/package.json'], { maxBuffer: 16 << 20 });
  return JSON.parse(stdout);
}

export const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
