// Which project configuration a command uses:
//   1. --config <file>; refused when it is empty
//   2. FOLIWAKE_CONFIG, which an installation may fill with its default (default-config.ts: source `default`)
//   3. ./foliwake.config.json in the current folder, only when this computer
//      trusts it as it is now (src/shared/config-trust.ts), or when it names no
//      credential variable and no address beyond this computer
//      (src/shared/config-trust-free.ts); said once on stderr.
// Nothing else is searched: no parent folders, no other names. Discovery
// fails closed: only "no such file" means absent; any other problem stops the
// command (it never falls back to a signed-in server).
import { lstatSync, statSync } from 'node:fs';
import path from 'node:path';

import { envName, setting } from '@foliwake/release-formats/brand';

import { CONFIG_FILE_NAME, type ProjectConfig } from '../sites/config.js';
import {
  ConfigEmptyError,
  ConfigRequiredError,
  ConfigUnreadableError,
  ConfigUntrustedError,
  DefaultConfigUnreadableError,
} from '../sites/config-required.js';
import { isTrusted } from '../shared/config-trust.js';
import { needsNoTrust } from '../shared/config-trust-free.js';
import { isDefaultConfig } from './default-config.js';

/** `default`: the file an installation offers when nobody names one (default-config.ts). */
export type ConfigSource = 'flag' | 'env' | 'default' | 'folder';

export interface ConfigChoice {
  /** Absolute path. */
  file: string;
  source: ConfigSource;
}

/** The configuration file in `cwd`, or null when there is none. Anything unclear throws CONFIG_UNREADABLE. */
export function folderConfig(cwd: string): string | null {
  return existingConfig(path.join(cwd, CONFIG_FILE_NAME), (detail) => new ConfigUnreadableError(detail));
}

/** `file` when it is there, null when it is not; anything unclear throws what `unreadable` makes of the reason. */
function existingConfig(file: string, unreadable: (detail: string) => Error): string | null {
  // Absent only when there is no directory entry at all: a link whose target is
  // missing is an entry, so it is unreadable, never "no configuration".
  try {
    lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw unreadable((error as NodeJS.ErrnoException).code ?? (error as Error).message);
  }
  let stats;
  try {
    stats = statSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw unreadable(code === 'ENOENT' ? 'it is a link to a missing file' : (code ?? (error as Error).message));
  }
  if (!stats.isFile()) throw unreadable('it is not a file');
  return file;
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
  // An unset variable in `--config "$FILE"`: never the same as not naming one, which would take another installation.
  if (flag?.trim() === '') throw new ConfigEmptyError();
  if (flag) return { file: path.resolve(cwd, flag), source: 'flag' };
  const fromEnv = setting('CONFIG', env);
  if (fromEnv) return { file: path.resolve(cwd, fromEnv), source: isDefaultConfig(env) ? 'default' : 'env' };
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
 * The same for a command that also works without any configuration. An installation's default is not the user's
 * choice: the folder's own file comes before it, and a default that is not there is no configuration. One that is
 * there and cannot be read stops the command: to go on would drop the checks that the file asks for.
 */
export function chooseOptionalConfig(flag: string | undefined, env = process.env): ConfigChoice | null {
  const choice = chooseConfig(flag, { env, announce: false });
  if (choice?.source !== 'default') return choice;
  const ofFolder = chooseConfig(undefined, { env: { ...env, [envName('CONFIG')]: undefined }, announce: false });
  if (ofFolder) return ofFolder;
  const file = existingConfig(choice.file, (detail) => new DefaultConfigUnreadableError(choice.file, detail));
  return file === null ? null : choice;
}

/** The configuration to use and who chose it, or CONFIG_REQUIRED. */
export function requireConfigChoice(flag: string | undefined): ConfigChoice {
  const chosen = chooseConfig(flag);
  if (!chosen) throw new ConfigRequiredError();
  return chosen;
}

/** The configuration file to use (absolute), or CONFIG_REQUIRED. */
export const requireConfig = (flag: string | undefined): string => requireConfigChoice(flag).file;

/** The project configuration: --config, FOLIWAKE_CONFIG, else ./foliwake.config.json (see above). */
export async function loadProject(flag: string | undefined): Promise<ProjectConfig> {
  const { loadProjectConfig } = await import('../sites/config.js');
  return loadProjectConfig({ file: requireConfig(flag) });
}
