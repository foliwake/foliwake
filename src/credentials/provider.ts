// The one resolver of credential values.
// A configuration names credentials by variable name only; the value is looked up here, at the
// moment an operation needs it, so a replaced value is used by the next operation without a restart.
//
// Backends, first answer wins:
//   - `env`: the process environment (read-only). An operator can always set a value explicitly.
//   - `file`: `<credentials folder>/<NAME>.json` (0600), written by `credentials.set`.
// Foliwake Cloud adds its own backend behind the same interface; callers do not change.
import type { Env } from '@foliwake/release-formats/brand';

import { envBackend } from './env-backend.js';
import { type CredentialBackend, type CredentialProvider, CredentialStoreError } from './types.js';
import { credentialsDirOf, type FileBackend, fileBackend } from './file-backend.js';

/** The provider of this process: the environment, then the credentials folder when one is configured. */
export function credentialProviderFor(env: Env, options: { dir?: string | null } = {}): CredentialProvider {
  const dir = options.dir === undefined ? credentialsDirOf(env) : options.dir;
  const stored = dir === null ? null : fileBackend(dir);
  const backends: CredentialBackend[] = stored === null ? [envBackend(env)] : [envBackend(env), stored];
  return chainOf(backends, stored);
}

async function firstAnswer(backends: readonly CredentialBackend[], name: string) {
  for (const backend of backends) {
    const found = await backend.read(name);
    if (found !== null) return { ...found, source: backend.source };
  }
  return null;
}

function chainOf(backends: readonly CredentialBackend[], stored: FileBackend | null): CredentialProvider {
  const requireStore = () => {
    if (stored !== null) return stored;
    const message = 'This server has no credentials folder; set FOLIWAKE_DATA_DIR or FOLIWAKE_CREDENTIALS_DIR.';
    throw new CredentialStoreError('CREDENTIALS_NOT_WRITABLE', message);
  };
  return {
    resolve: async ({ name }) => (await firstAnswer(backends, name))?.value ?? null,
    async describe(name) {
      const found = await firstAnswer(backends, name);
      if (found === null) return { set: false, source: null };
      const { updatedAt, by } = found;
      return { set: true, source: found.source, ...(updatedAt ? { updatedAt } : {}), ...(by ? { by } : {}) };
    },
    set: async (name, value, { by }) => requireStore().write(name, value, by),
    remove: async (name) => (stored === null ? false : stored.remove(name)),
    storedNames: async () => (stored === null ? [] : stored.names()),
    writable: () => stored !== null,
  };
}

export * from './types.js';
