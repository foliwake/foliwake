// Which engine this is, for clients: its package version and the build it runs (the input hash of
// dist/.build-stamp, written by tools/build.mjs). Read once; a missing file says "unknown".
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readOrNull(file: string): string | null {
  try {
    return readFileSync(path.join(ENGINE_ROOT, file), 'utf8');
  } catch {
    return null;
  }
}

function packageVersion(): string {
  const text = readOrNull('package.json');
  const version = text === null ? undefined : (JSON.parse(text) as { version?: unknown }).version;
  return typeof version === 'string' ? version : 'unknown';
}

function buildId(): string | null {
  const stamp = readOrNull('dist/.build-stamp')?.trim().split(/\s+/)[0];
  return stamp ? stamp.slice(0, 12) : null;
}

let identity: { version: string; build: string | null } | null = null;

/** The engine's package version and build id. */
export function engineIdentity(): { version: string; build: string | null } {
  identity ??= { version: packageVersion(), build: buildId() };
  return identity;
}

/** How the engine's own CLI names itself to a server (`X-Foliwake-Cli`). */
export function engineClientName(): string {
  return `foliwake-engine/${engineIdentity().version}`;
}
