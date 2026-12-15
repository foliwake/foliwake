// Build freshness for the compiled engine and its workspace library
// packages (LIBRARY_PACKAGES). Bootstrap code, plain JavaScript by design: it
// must run before (and without) the TypeScript build.
//
// Engine stamp (dist/.build-stamp): `<engine input hash> <package stamps>`.
// The engine input hash is a SHA-256 over every engine build input — the files
// under src/ that tsconfig.json compiles, plus tsconfig.json itself, and
// the dashboard sources under admin-ui/ that Vite builds into
// dist/admin-ui/, plus the lockfile that pins Vite/React. The second field is
// the stamps of the library packages the engine runs with (ENGINE_LIBRARIES),
// in build order, joined by commas.
//
// Package stamp (<package>/dist/.build-stamp): a SHA-256 over the package's
// build inputs (its src/, package.json and tsconfig.json), followed by `+` and
// the stamp of each library package it depends on.
//
// Artifact manifests (.build-manifest.json next to each stamp): every emitted
// file (source maps excluded) with its size and SHA-256. Stamps say which
// sources an output was built from; manifests say the output is complete and
// unchanged, so one deleted or altered compiled file makes the build stale.
//
// Content hashing (not mtimes) survives checkouts and copies. In a runtime
// layout (Docker image, `npm pack` install) there are no sources: the input
// comparisons are skipped, the manifests and the engine/package binding are
// still checked.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DIST = path.join(ROOT, 'dist');
export const STAMP = path.join(DIST, '.build-stamp');
export const STAMP_FILE = '.build-stamp';
export const MANIFEST_FILE = '.build-manifest.json';

/**
 * The workspace library packages, in build order: a package depends only on
 * those before it. `label` names it in messages.
 */
export const LIBRARY_PACKAGES = Object.freeze([
  Object.freeze({ name: '@foliwake/versioned-repository', label: 'storage package', dependsOn: Object.freeze([]) }),
  Object.freeze({
    name: '@foliwake/eligibility',
    label: 'eligibility package',
    dependsOn: Object.freeze(['@foliwake/versioned-repository']),
  }),
  Object.freeze({ name: '@foliwake/release-formats', label: 'formats package', dependsOn: Object.freeze(['@foliwake/versioned-repository']) }),
  Object.freeze({
    name: '@foliwake/origin',
    label: 'origin package',
    dependsOn: Object.freeze(['@foliwake/eligibility', '@foliwake/versioned-repository', '@foliwake/release-formats']),
  }),
  Object.freeze({ name: '@foliwake/plugin-api', label: 'plugin API package', dependsOn: Object.freeze([]) }),
  Object.freeze({ name: '@foliwake/indexed-file', label: 'indexed file package', dependsOn: Object.freeze([]) }),
  Object.freeze({
    name: '@foliwake/tabular-core',
    label: 'tabular package',
    dependsOn: Object.freeze(['@foliwake/indexed-file']),
  }),
]);

/**
 * The shipped connectors written in TypeScript (plugins/<name>: src/ compiled to dist/), in build order: a
 * connector depends only on those before it (`dependsOn`, the connectors it imports). They compile against the
 * engine's declarations (`foliwake/plugin-helpers`), so they are built after the engine. They are not part of
 * the engine's freshness check: a connector that is missing or broken is a plugin registry problem, never a
 * reason to refuse the engine (contract §2). `--if-stale` builds still rebuild a stale one.
 */
export const CONNECTOR_PACKAGES = Object.freeze([
  Object.freeze({ name: '@foliwake/google-docs', label: 'Google Docs connector', dependsOn: Object.freeze([]) }),
  Object.freeze({
    name: '@foliwake/git-markdown',
    label: 'Git Markdown connector',
    dependsOn: Object.freeze(['@foliwake/google-docs']),
  }),
  Object.freeze({ name: '@foliwake/drupal', label: 'Drupal connector', dependsOn: Object.freeze([]) }),
  Object.freeze({
    name: '@foliwake/google-drive-markdown',
    label: 'Google Drive Markdown connector',
    dependsOn: Object.freeze(['@foliwake/google-docs']),
  }),
]);

const libraryNamed = (name) => [...LIBRARY_PACKAGES, ...CONNECTOR_PACKAGES].find((library) => library.name === name);

/**
 * The library packages the engine itself runs with, in build order: its own
 * package.json dependencies and, through `dependsOn`, theirs (the Docker
 * image copies exactly these). Freshness checks and the engine stamp cover
 * these. The app packages (@foliwake/server, client, react, next,
 * blocks-contract) are not here: they come built from npm (foliwake-js).
 */
function engineLibraries() {
  const { dependencies = {} } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const needed = new Set(Object.keys(dependencies));
  // Reverse build order: a package's dependencies come after it, so the closure is complete in one pass.
  for (const library of [...LIBRARY_PACKAGES].reverse()) {
    if (!needed.has(library.name)) continue;
    for (const name of library.dependsOn) {
      needed.add(name);
    }
  }
  return Object.freeze(LIBRARY_PACKAGES.filter((library) => needed.has(library.name)));
}

export const ENGINE_LIBRARIES = engineLibraries();

// Not compiler inputs: this directory and the launchers (keep in sync with
// "exclude" in tsconfig.json).
const EXCLUDED = new Set(['src/bootstrap', 'src/cli/foliwake.js', 'src/cdn/setup.js']);
const INPUT = /\.ts$/;

// Dashboard inputs: every file under admin-ui/ (sources, index.html, Vite
// and TypeScript configuration, dev fixtures) except tool caches.
const UI_DIR = 'admin-ui';
const UI_SKIPPED = new Set(['node_modules', '.DS_Store']);
const LOCKFILE = 'pnpm-lock.yaml';
function walk(base, relative, out, accept = (name) => INPUT.test(name)) {
  for (const entry of readdirSync(path.join(base, relative), { withFileTypes: true })) {
    const child = `${relative}/${entry.name}`;
    if (EXCLUDED.has(child) || UI_SKIPPED.has(entry.name)) continue;
    if (entry.isDirectory()) walk(base, child, out, accept);
    else if (accept(entry.name)) out.push(child);
  }
  return out;
}

function hashFiles(base, files) {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${file}\0`);
    hash.update(readFileSync(path.join(base, file)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

const uiInputs = () => (existsSync(path.join(ROOT, UI_DIR)) ? walk(ROOT, UI_DIR, [], (name) => !UI_SKIPPED.has(name)) : []);

/** Hash of the current engine build inputs, or null in a runtime layout without sources. */
export function sourceHash() {
  if (!existsSync(path.join(ROOT, 'tsconfig.json'))) return null;
  const extra = existsSync(path.join(ROOT, LOCKFILE)) ? [LOCKFILE] : [];
  return hashFiles(ROOT, ['tsconfig.json', ...walk(ROOT, 'src', []).sort(), ...uiInputs().sort(), ...extra]);
}

/**
 * A library package's directory as this engine resolves it (the workspace
 * link in a checkout and in the Docker image, node_modules in an installed
 * engine), or null when it is not installed.
 */
export function packageDir(library) {
  try {
    return path.dirname(realpathSync(createRequire(path.join(ROOT, 'package.json')).resolve(`${library.name}/package.json`)));
  } catch {
    return null;
  }
}

/** Hash of a package's build inputs, or null where it has no sources (runtime layouts). */
export function packageSourceHash(library) {
  const dir = packageDir(library);
  if (dir === null || !existsSync(path.join(dir, 'tsconfig.json')) || !existsSync(path.join(dir, 'src'))) return null;
  return hashFiles(dir, ['package.json', 'tsconfig.json', ...walk(dir, 'src', []).sort()]);
}

const readTrimmed = (file) => {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
};

/** The engine input hash the current dist/ was built from (first stamp field), or null. */
export function builtHash() {
  return readTrimmed(STAMP)?.split(' ')[0] ?? null;
}

/** The package stamps the current dist/ was compiled against (second stamp field), or null. */
export function builtPackageStamps() {
  return readTrimmed(STAMP)?.split(' ')[1] ?? null;
}

/** A package build's stamp, or null when it has not been built. */
export function packageBuiltStamp(library) {
  const dir = packageDir(library);
  return dir === null ? null : readTrimmed(path.join(dir, 'dist', STAMP_FILE));
}

/** The stamps of a package's own dependencies, as its stamp records them. */
function dependencyStamps(library) {
  return library.dependsOn.map((name) => packageBuiltStamp(libraryNamed(name)) ?? 'unbuilt');
}

/** The stamp to write for a package built now from its current inputs. */
export function packageStampFor(library, inputHash) {
  return [inputHash, ...dependencyStamps(library)].join('+');
}

/** The stamps of the engine's library packages as built now, for the engine stamp. */
export function currentPackageStamps() {
  return ENGINE_LIBRARIES.map(packageBuiltStamp).join(',');
}

/** Every emitted file of a build output (source maps, stamp and manifest excluded), sorted. */
function outputFiles(dir) {
  return walk(dir, '.', [], (name) => !name.endsWith('.map') && name !== STAMP_FILE && name !== MANIFEST_FILE)
    .map((file) => file.slice(2))
    .sort();
}

const fileDigest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Writes the artifact manifest of a finished build output directory (before it is swapped in). */
export function writeManifest(dir) {
  const files = {};
  for (const file of outputFiles(dir)) {
    const full = path.join(dir, file);
    files[file] = { size: statSync(full).size, sha256: fileDigest(full) };
  }
  writeFileSync(path.join(dir, MANIFEST_FILE), `${JSON.stringify({ files }, null, 1)}\n`);
}

/** null when every file the manifest lists exists with its size and digest, else a reason. */
export function manifestProblem(dir, what) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), 'utf8'));
  } catch {
    return `the ${what} build has no artifact manifest`;
  }
  const files = manifest && typeof manifest === 'object' ? manifest.files : null;
  if (!files || typeof files !== 'object' || Object.keys(files).length === 0) return `the ${what} artifact manifest is invalid`;
  for (const [file, entry] of Object.entries(files)) {
    // A malformed entry is a stale build (the coordinator rebuilds it), never an exception.
    if (!entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.size) || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      return `the ${what} artifact manifest is invalid (${file})`;
    }
    const full = path.join(dir, file);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      return `the ${what} build is incomplete (${file} is missing)`;
    }
    let digest;
    try {
      digest = stat.isFile() && stat.size === entry.size ? fileDigest(full) : null;
    } catch {
      digest = null;
    }
    if (digest !== entry.sha256) return `the ${what} build is damaged (${file} changed)`;
  }
  return null;
}

/** null when a package's dist/ matches its sources and dependencies and is complete, else a reason. */
export function packageStaleReason(library) {
  const dir = packageDir(library);
  if (dir === null) return `the ${library.label} ${library.name} is not installed`;
  const built = packageBuiltStamp(library);
  if (!existsSync(path.join(dir, 'dist')) || built === null) return `the ${library.label} has not been built`;
  const [builtInputHash, ...builtDependencies] = built.split('+');
  const current = packageSourceHash(library);
  if (current !== null && current !== builtInputHash) return `the ${library.label} sources changed since the last build`;
  const expectedDependencies = dependencyStamps(library).join('+');
  if (builtDependencies.join('+') !== expectedDependencies) return `the ${library.label} was built against another build of its dependencies`;
  return manifestProblem(path.join(dir, 'dist'), library.label);
}

/** The first reason any of `libraries` (default: every library package) is stale, or null when all are current. */
export function librariesStaleReason(libraries = LIBRARY_PACKAGES) {
  for (const library of libraries) {
    const reason = packageStaleReason(library);
    if (reason) return reason;
  }
  return null;
}

/** The first library package whose current build differs from the one the engine stamp records, or null. */
function libraryEngineWasNotBuiltAgainst() {
  const builtAgainst = builtPackageStamps()?.split(',') ?? [];
  return ENGINE_LIBRARIES.find((library, position) => builtAgainst[position] !== packageBuiltStamp(library)) ?? null;
}

/** The first reason a shipped connector's build is stale, or null when all are current. */
export function connectorsStaleReason() {
  return librariesStaleReason(CONNECTOR_PACKAGES);
}

/** null when dist/ and the engine's library packages match their sources and are complete (or no sources exist), else a reason. */
export function staleReason() {
  const librariesReason = librariesStaleReason(ENGINE_LIBRARIES);
  if (librariesReason) return librariesReason;
  const built = builtHash();
  if (!existsSync(DIST) || built === null) return 'the engine has not been built';
  const current = sourceHash();
  if (current !== null && current !== built) return 'the engine sources changed since the last build';
  const outdatedLibrary = libraryEngineWasNotBuiltAgainst();
  if (outdatedLibrary) return `the engine was built against another build of the ${outdatedLibrary.label}`;
  return manifestProblem(DIST, 'engine');
}
