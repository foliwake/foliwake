// Trusted project configurations (like `direnv allow`): a
// configuration found in the current folder, rather than named with --config
// or FOLIWAKE_CONFIG, is used only when this computer trusted that file with
// exactly these contents. A cloned repository's foliwake.config.json can name
// any endpoint and any environment variables; until someone has read it and
// run `foliwake config trust`, nothing reads it, no credential leaves this
// computer, and no command falls back to a signed-in server.
// The record: <config dir>/trusted-configs.json, {"version": 1, "configs": {"<real path>": "<sha256>"}}.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { configDir } from './config-dir.js';

interface TrustRecord {
  version: 1;
  configs: Record<string, string>;
}

const recordFile = (env: NodeJS.ProcessEnv) => path.join(configDir(env), 'trusted-configs.json');

/** The trust record; a missing file is empty, an unreadable one an error (fail closed). */
function readRecord(env: NodeJS.ProcessEnv): TrustRecord {
  let raw: string;
  try {
    raw = readFileSync(recordFile(env), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, configs: {} };
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<TrustRecord>;
  if (parsed.version !== 1 || typeof parsed.configs !== 'object' || parsed.configs === null) throw new Error(`${recordFile(env)} is not a trust record`);
  return { version: 1, configs: { ...parsed.configs } };
}

/** The real path and the sha256 of the file's bytes now. */
export function configIdentity(file: string): { real: string; sha256: string } {
  const real = realpathSync(file);
  return { real, sha256: createHash('sha256').update(readFileSync(real)).digest('hex') };
}

/** True when this computer trusted the file with exactly its current contents. Throws when that cannot be read. */
export function isTrusted(file: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const { real, sha256 } = configIdentity(file);
  return readRecord(env).configs[real] === sha256;
}

/** Records the file, as it is now, as trusted. */
export function trustConfig(file: string, env: NodeJS.ProcessEnv = process.env): { real: string; sha256: string; record: string } {
  const identity = configIdentity(file);
  const record = readRecord(env);
  record.configs[identity.real] = identity.sha256;
  const target = recordFile(env);
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, target);
  return { ...identity, record: target };
}
