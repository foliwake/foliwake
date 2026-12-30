// Which engine this is, for people, clients and records: its version, its place on main and the build it runs (the
// input hash of dist/.build-stamp, written by tools/build.mjs). Read once; a missing or damaged file never stops
// the engine. Caches use the build alone: the same sources give the same build, whatever version.json says.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEVELOPMENT, parseEngineBuild, versionText } from './engine-version.js';

const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export interface EngineIdentity {
  /** The version as people read it. */
  version: string;
  build: string | null;
  /** As the image says; null: unknown. Nothing proves it: anybody can build an image that says the same. */
  commit: string | null;
  position: number | null;
}

/** Null: there is no such file. One that cannot be read counts as an empty one. */
function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : '';
  }
}

let packaged: string | null = null;

function readPackageVersion(): string {
  const text = readOrNull(path.join(ENGINE_ROOT, 'package.json'));
  const version = text ? (JSON.parse(text) as { version?: unknown }).version : undefined;
  return typeof version === 'string' ? version : 'unknown';
}

/** The version of package.json, which no release changes: what a stranger may know. */
export function packageVersion(): string {
  packaged ??= readPackageVersion();
  return packaged;
}

function buildId(root: string): string | null {
  const stamp = readOrNull(path.join(root, 'dist/.build-stamp'))?.trim().split(/\s+/)[0];
  return stamp ? stamp.slice(0, 12) : null;
}

/** The identity of the engine in the folder `root`. Without version.json (a checkout) it is a development build. */
export function readEngineIdentity(root: string): EngineIdentity {
  const text = readOrNull(path.join(root, 'version.json'));
  const engineBuild = text === null ? DEVELOPMENT : parseEngineBuild(text);
  const build = buildId(root);
  return {
    version: versionText(engineBuild, build),
    build,
    commit: engineBuild?.commit ?? null,
    position: engineBuild?.position ?? null,
  };
}

let identity: EngineIdentity | null = null;

/** The identity of this engine. */
export function engineIdentity(): EngineIdentity {
  identity ??= readEngineIdentity(ENGINE_ROOT);
  return identity;
}

/** How the engine's own CLI names itself to a server (`X-Foliwake-Cli`). */
export function engineClientName(): string {
  return `foliwake-engine/${packageVersion()}`;
}
