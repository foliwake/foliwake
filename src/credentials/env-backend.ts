// Credential values from the process environment: read-only, first in the chain.
import type { Env } from '@foliwake/release-formats/brand';

import type { CredentialBackend } from './types.js';

export function envBackend(env: Env): CredentialBackend {
  return {
    source: 'env',
    async read(name) {
      const value = env[name];
      return value === undefined || value === '' ? null : { value };
    },
  };
}
