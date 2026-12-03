// Product naming in one place. Persistent formats (record schemas, store keys,
// URLs) never contain the product name.
import path from 'node:path';

/** The environment as read by Foliwake (process.env or a test double). */
export type Env = Readonly<Record<string, string | undefined>>;

export const BRAND = Object.freeze({
  displayName: 'Foliwake',
  command: 'foliwake',
  envPrefix: 'FOLIWAKE_',
  stateDirName: '.foliwake',
});

// Reads `<prefix><name>` from the environment, e.g. setting('S3_BUCKET').
export function setting(name: string, env: Env = process.env): string | undefined {
  return env[`${BRAND.envPrefix}${name}`];
}

// Name of an environment variable as users should write it.
export function envName(name: string): string {
  return `${BRAND.envPrefix}${name}`;
}

// Local, git-ignored state: publisher database and caches. Override with <prefix>STATE_DIR.
export function stateDir(cwd: string, env: Env = process.env): string {
  return path.resolve(cwd, setting('STATE_DIR', env) ?? BRAND.stateDirName);
}
