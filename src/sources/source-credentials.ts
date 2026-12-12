// The credentials of one sync or connection check: the declared fields only, each value looked
// up through the credential resolver (src/credentials/provider.ts) when the job starts.
// This is where values are handed to plugin code, so a reserved name (src/credentials/reserved.ts)
// is refused here as well as when the configuration loads: the job fails, no backend is asked.
import type { Env } from '@foliwake/release-formats/brand';

import { type CredentialProvider, CredentialStoreError, credentialProviderFor } from '../credentials/provider.js';
import { pluginCredentialProblem } from '../credentials/reserved.js';
import type { PluginSource } from './config.js';

type Resolved = Extract<PluginSource, { ok: true }>;
type Credentials = { ok: true; values: Record<string, string> } | { ok: false; message: string };

/** The resolver a job uses: the one it was given, else the one of its environment. */
export function providerOf(options: {
  credentials?: CredentialProvider | undefined;
  env?: Env | undefined;
}): CredentialProvider {
  return options.credentials ?? credentialProviderFor(options.env ?? process.env);
}

function notSet(variable: string | undefined, field: string): string {
  const name = variable ?? `(none configured for ${field})`;
  return `credential variable ${name} is not set; set it in the server environment or with \`foliwake credential set\``;
}

/** A stored value that cannot be read is the job's refusal, never an exception with its text. */
async function lookUp(provider: CredentialProvider, site: string, name: string): Promise<string | null | Error> {
  const reserved = pluginCredentialProblem(name, 'credential variable');
  if (reserved !== null) return new Error(reserved);
  try {
    return await provider.resolve({ site, name });
  } catch (error) {
    if (error instanceof CredentialStoreError) return error;
    throw error;
  }
}

export async function credentialsOf(
  resolved: Resolved,
  provider: CredentialProvider,
  site: string,
): Promise<Credentials> {
  const values: Record<string, string> = {};
  for (const field of resolved.registered.descriptor.credentialSchema) {
    const variable = resolved.source.credentials[field.name];
    const value = variable === undefined ? null : await lookUp(provider, site, variable);
    if (value instanceof Error) return { ok: false, message: value.message };
    if (value === null) {
      if (field.required || variable !== undefined) return { ok: false, message: notSet(variable, field.name) };
      continue;
    }
    values[field.name] = value;
  }
  return { ok: true, values };
}
