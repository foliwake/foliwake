// P6 in the CLI (design §3): rows are compared with the credential values of the site configuration the command
// runs in, through the engine's own secret set. Outside a site there is nothing to compare with, and the build
// says "no secret check". Values are only compared; none is printed.
import { readFile } from 'node:fs/promises';

import type { LeaksSecret } from '@foliwake/tabular-core';

import { chooseConfig } from '../cli/config-file.js';
import { credentialProviderFor } from '../credentials/provider.js';
import { SecretSet } from '../sources/secrets.js';

/** Keys whose string value names a credential variable (accessKeyEnv, previewTokenEnv, purgeTokenEnv …). */
const CREDENTIAL_KEY = /Env$/;
/** The variables a `storage` entry uses when it names none. */
const DEFAULT_STORAGE_NAMES = ['FOLIWAKE_S3_ACCESS_KEY', 'FOLIWAKE_S3_SECRET_KEY'];

export interface SiteSecrets {
  leaksSecret: LeaksSecret | null;
  /** One line for people: what was compared, never a value. */
  summary: string;
}

/** Every credential variable a parsed configuration names: `*Env` keys and the maps of source `credentials`. */
export function credentialNames(value: unknown, names = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => credentialNames(item, names));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return names;
  for (const [key, inner] of Object.entries(value)) {
    if (CREDENTIAL_KEY.test(key) && typeof inner === 'string') names.add(inner);
    else if (key === 'credentials' && inner !== null && typeof inner === 'object') {
      for (const name of Object.values(inner)) if (typeof name === 'string') names.add(name);
    } else credentialNames(inner, names);
  }
  return names;
}

async function resolvedValues(names: Iterable<string>, env: NodeJS.ProcessEnv): Promise<string[]> {
  const provider = credentialProviderFor(env);
  const values: string[] = [];
  for (const name of names) {
    const value = await provider.resolve({ site: '', name });
    if (value !== null) values.push(value);
  }
  return values;
}

/** The secret check of a build: the configuration named by --config, FOLIWAKE_CONFIG or the current folder. */
export async function siteSecrets(configFlag: string | undefined, env = process.env): Promise<SiteSecrets> {
  const choice = chooseConfig(configFlag, { env, announce: false });
  if (choice === null) return { leaksSecret: null, summary: 'no secret check: no site configuration here' };
  const names = credentialNames(JSON.parse(await readFile(choice.file, 'utf8')) as unknown);
  for (const name of DEFAULT_STORAGE_NAMES) names.add(name);
  const values = await resolvedValues(names, env);
  const secrets = new SecretSet(values);
  const summary = `secret check: ${secrets.values.length} credential value(s) of ${choice.file}`;
  return { leaksSecret: (text) => secrets.leaks(text), summary };
}
