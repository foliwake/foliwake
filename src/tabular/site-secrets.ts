// P6 in the CLI (design §3): rows are compared with the credential values of the site configuration the command
// runs in. The configuration is loaded and checked as every engine command loads it (an invalid one stops the
// build: it can never weaken the check), with the sites of a server's site store; every credential variable it
// names is resolved by the engine's credential provider. Values are only compared; none is printed.
import { readFile } from 'node:fs/promises';

import type { LeaksSecret } from '@foliwake/tabular-core';

import { chooseConfig } from '../cli/config-file.js';
import { credentialProviderFor } from '../credentials/provider.js';
import { loadProjectConfig } from '../sites/config.js';
import { withStoredSites } from '../sites/stored-project.js';

/** Keys whose string value names a credential variable (accessKeyEnv, previewTokenEnv, purgeTokenEnv …). */
const CREDENTIAL_KEY = /Env$/;
/** The variables a `storage` entry uses when it names none. */
const DEFAULT_STORAGE_NAMES = ['FOLIWAKE_S3_ACCESS_KEY', 'FOLIWAKE_S3_SECRET_KEY'];
/**
 * Values shorter than this occur in ordinary text, so a row matches them only when a whole value equals one;
 * longer values are found anywhere inside a value.
 */
const SUBSTRING_MIN = 8;

export interface SiteSecrets {
  leaksSecret: LeaksSecret | null;
  /** One line for people: what was compared, never a value. */
  summary: string;
}

/** Every credential variable a configuration names: `*Env` keys and the maps of source `credentials`. */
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

/** The configuration as the engine uses it: checked, and with the sites of a site store when it has one. */
async function effectiveConfiguration(file: string): Promise<unknown> {
  await loadProjectConfig({ file });
  const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;
  const stored = await withStoredSites(raw, file);
  if ('problems' in stored) throw new Error(`${file}: ${stored.problems.join('; ')}`);
  return stored.raw;
}

async function resolvedValues(names: Iterable<string>, env: NodeJS.ProcessEnv): Promise<string[]> {
  const provider = credentialProviderFor(env);
  const values: string[] = [];
  for (const name of names) {
    const value = await provider.resolve({ site: '', name });
    if (value !== null && value !== '') values.push(value);
  }
  return values;
}

/** P6 over the values: long ones anywhere in a scalar, short ones as whole scalars. */
export function secretMatcher(values: string[]): LeaksSecret {
  const long = values.filter((v) => v.length >= SUBSTRING_MIN);
  const short = new Set(values.filter((v) => v.length < SUBSTRING_MIN));
  return (text) => short.has(text) || long.some((value) => text.includes(value));
}

/** The secret check of a build: the configuration named by --config, FOLIWAKE_CONFIG or the current folder. */
export async function siteSecrets(configFlag: string | undefined, env = process.env): Promise<SiteSecrets> {
  const choice = chooseConfig(configFlag, { env, announce: false });
  if (choice === null) return { leaksSecret: null, summary: 'no secret check: no site configuration here' };
  const names = credentialNames(await effectiveConfiguration(choice.file));
  for (const name of DEFAULT_STORAGE_NAMES) names.add(name);
  const values = [...new Set(await resolvedValues(names, env))];
  const summary = `secret check: ${values.length} credential value(s) of ${choice.file}`;
  return { leaksSecret: secretMatcher(values), summary };
}
