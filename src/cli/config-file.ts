// Which project configuration a command uses:
//   1. --config <file>
//   2. FOLIWAKE_CONFIG (the server image presets it to the server's own file: source `preset`)
//   3. ./foliwake.config.json in the current folder, only when this computer
//      trusts it as it is now (src/shared/config-trust.ts), or when it names no
//      credential variable and no address beyond this computer
//      (src/shared/config-trust-free.ts); said once on stderr.
// Nothing else is searched: no parent folders, no other names. Discovery
// fails closed: only "no such file" means absent; any other problem stops the
// command (it never falls back to a signed-in server).
import { existsSync, lstatSync, statSync } from 'node:fs';
import path from 'node:path';

import { envName, setting } from '@foliwake/release-formats/brand';

import { CONFIG_FILE_NAME, type ProjectConfig } from '../sites/config.js';
import { ConfigRequiredError, ConfigUnreadableError, ConfigUntrustedError } from '../sites/config-required.js';
import { isTrusted } from '../shared/config-trust.js';
import { needsNoTrust } from '../shared/config-trust-free.js';

/** `preset`: FOLIWAKE_CONFIG names the server's own file, as its image sets it for every command. */
export type ConfigSource = 'flag' | 'env' | 'preset' | 'folder';

export interface ConfigChoice {
  /** Absolute path. */
  file: string;
  source: ConfigSource;
}

/** The configuration file in `cwd`, or null when there is none. Anything unclear throws CONFIG_UNREADABLE. */
export function folderConfig(cwd: string): string | null {
  const file = path.join(cwd, CONFIG_FILE_NAME);
  // Absent only when there is no directory entry at all: a link whose target is
  // missing is an entry, so it is unreadable, never "no configuration".
  try {
    lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ConfigUnreadableError((error as NodeJS.ErrnoException).code ?? (error as Error).message);
  }
  let stats;
  try {
    stats = statSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ConfigUnreadableError(code === 'ENOENT' ? 'it is a link to a missing file' : (code ?? (error as Error).message));
  }
  if (!stats.isFile()) throw new ConfigUnreadableError('it is not a file');
  return file;
}

/** Where `foliwake server` keeps its configuration (one-port/first-start.ts); null without a data folder. */
function serverConfig(env: NodeJS.ProcessEnv): string | null {
  const dataDir = setting('DATA_DIR', env);
  return dataDir ? path.resolve(dataDir, CONFIG_FILE_NAME) : null;
}

let announced = false;

/** Why a found file may be used ("trusted", or it names nothing to send), or null when it may not. */
function trustOf(found: string, env: NodeJS.ProcessEnv): string | null {
  let trusted: boolean;
  try {
    trusted = isTrusted(found, env);
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
    throw new ConfigUnreadableError(`its trust could not be checked: ${reason}`);
  }
  if (trusted) return 'trusted';
  return needsNoTrust(found) ? 'names no credentials' : null;
}

/**
 * The configuration to use, or null when none is named and the folder has none.
 * A found file that is not trusted throws CONFIG_UNTRUSTED.
 */
export function chooseConfig(flag: string | undefined, { env = process.env, cwd = process.cwd(), announce = true }: { env?: NodeJS.ProcessEnv; cwd?: string; announce?: boolean } = {}): ConfigChoice | null {
  if (flag) return { file: path.resolve(cwd, flag), source: 'flag' };
  const fromEnv = setting('CONFIG', env);
  if (fromEnv) {
    const file = path.resolve(cwd, fromEnv);
    return { file, source: file === serverConfig(env) ? 'preset' : 'env' };
  }
  const found = folderConfig(cwd);
  if (!found) return null;
  const why = trustOf(found, env);
  if (why === null) throw new ConfigUntrustedError();
  if (announce && !announced) {
    announced = true;
    process.stderr.write(`Configuration: ./${CONFIG_FILE_NAME} (found in this folder, ${why}; --config or FOLIWAKE_CONFIG name another)\n`);
  }
  return { file: found, source: 'folder' };
}

/**
 * The same for a command that also works without any configuration. A preset is not the user's choice: the
 * folder's own file comes before it, and a preset file that does not exist is no configuration.
 */
export function chooseOptionalConfig(flag: string | undefined, env = process.env): ConfigChoice | null {
  const choice = chooseConfig(flag, { env, announce: false });
  if (choice?.source !== 'preset') return choice;
  const ofFolder = chooseConfig(undefined, { env: { ...env, [envName('CONFIG')]: undefined }, announce: false });
  return ofFolder ?? (existsSync(choice.file) ? choice : null);
}

/** The configuration file to use (absolute), or CONFIG_REQUIRED. */
export function requireConfig(flag: string | undefined): string {
  const chosen = chooseConfig(flag);
  if (!chosen) throw new ConfigRequiredError();
  return chosen.file;
}

/** The project configuration: --config, FOLIWAKE_CONFIG, else ./foliwake.config.json (see above). */
export async function loadProject(flag: string | undefined): Promise<ProjectConfig> {
  const { loadProjectConfig } = await import('../sites/config.js');
  return loadProjectConfig({ file: requireConfig(flag) });
}
