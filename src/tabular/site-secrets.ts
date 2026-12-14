// P6 in the CLI (design §3): rows are compared, with the engine's own secret set, with the credential values of
// the site configuration the command runs in. The configuration is loaded and checked as every engine command
// loads it (an invalid one stops the build: it can never weaken the check), with the sites of a server's site
// store; every credential variable it names is resolved by the engine's credential provider. Values are only
// compared; none is printed.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { BRAND } from '@foliwake/release-formats/brand';
import type { LeaksSecret } from '@foliwake/tabular-core';

import { chooseConfig, folderConfig } from '../cli/config-file.js';
import { credentialProviderFor } from '../credentials/provider.js';
import { parseProjectConfig } from '../sites/config.js';
import { credentialFields, SITE_CREDENTIAL_DEFAULTS } from '../sites/credential-env.js';
import type { JsonObject } from '../sites/store/types.js';
import { serverSettingsOf, siteStoreSettingOf, storedSitesProblems } from '../sites/stored-project.js';
import { SecretSet } from '../sources/secrets.js';
import { readStoredSites } from './stored-sites.js';

function configProblem(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** A credential variable name, as the configuration rules accept it. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** Keys of the provisioning template that name credential variables (`accessKeyEnv` …). */
const CREDENTIAL_KEY = /Env$/;
/** The engine's secret set leaves out values this short (they occur in ordinary text): they match whole values. */
const SET_MIN = 3;

export interface SiteSecrets {
  leaksSecret: LeaksSecret | null;
  /** One line for people: what was compared, never a value. */
  summary: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** `*Env` names anywhere in the provisioning template (the storage of sites the server creates). */
function provisioningNames(value: unknown, add: (name: unknown) => void): void {
  if (Array.isArray(value)) value.forEach((item) => provisioningNames(item, add));
  if (!isObject(value)) return;
  for (const [key, inner] of Object.entries(value)) {
    if (CREDENTIAL_KEY.test(key)) add(inner);
    else provisioningNames(inner, add);
  }
}

/**
 * The engine's default storage variables, for a site whose S3 storage names no keys (a file-system store needs
 * none). An absent preview token resolves to none, so it adds nothing.
 */
function defaultNames(site: Record<string, unknown>): string[] {
  const storage = site.storage;
  if (!isObject(storage) || storage.accessKeyEnv !== undefined) return [];
  if (typeof storage.endpoint === 'string' && storage.endpoint.startsWith('file:')) return [];
  return [...SITE_CREDENTIAL_DEFAULTS]
    .filter((setting) => setting !== 'PREVIEW_TOKEN')
    .map((setting) => `${BRAND.envPrefix}${setting}`);
}

/**
 * The credential variables a configuration names: every site's credential fields as the engine lists them
 * (storage, preview token, cache and its providers), its sources' credential maps, the engine's defaults a site
 * uses because it names none, and the provisioning template.
 */
export function credentialNames(config: unknown): Set<string> {
  const names = new Set<string>();
  const add = (name: unknown) => {
    if (typeof name === 'string' && ENV_NAME.test(name)) names.add(name);
  };
  if (!isObject(config)) return names;
  for (const site of Array.isArray(config.sites) ? config.sites : []) {
    if (!isObject(site)) continue;
    for (const [, name] of credentialFields(site)) add(name);
    for (const name of defaultNames(site)) add(name);
    for (const source of Array.isArray(site.sources) ? site.sources : []) {
      if (isObject(source) && isObject(source.credentials)) Object.values(source.credentials).forEach(add);
    }
  }

  provisioningNames(config.provisioning, add);
  return names;
}

/**
 * The configuration as the engine uses it, from one reading of the file: the sites of a site store composed in,
 * and that composed configuration checked by the engine's own parser.
 */
async function effectiveConfiguration(file: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  const text = await readFile(file, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw configProblem('CONFIG_INVALID', `${file}: not JSON`);
  }
  // A site store is read without touching it (stored-sites.ts); its sites take the place of the file's.
  const setting = siteStoreSettingOf(raw, file);
  let composed = raw;
  if (setting !== null) {
    const problems = storedSitesProblems(raw as JsonObject);
    if (problems.length > 0) throw configProblem('CONFIG_INVALID', `${file}: ${problems.join('; ')}`);
    composed = { ...serverSettingsOf(raw as JsonObject), sites: readStoredSites(setting.file) };
  }
  await parseProjectConfig({ raw: composed, file, env, allowNoSites: setting !== null });
  return composed;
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

/** P6 with the engine's secret set (any value of 3 characters or more, anywhere); shorter ones as whole values. */
export function secretMatcher(values: string[]): LeaksSecret {
  const set = new SecretSet(values);
  const short = new Set(values.filter((v) => v.length < SET_MIN));
  return (text) => short.has(text) || set.leaks(text);
}

/**
 * The configuration of the build: --config, FOLIWAKE_CONFIG or the current folder's. When one is named and the
 * folder has another, the build stops: a named file must never replace the credentials of the site it runs in.
 */
function chosenConfiguration(configFlag: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const choice = chooseConfig(configFlag, { env, announce: false });
  if (choice === null || choice.source === 'folder') return choice?.file ?? null;
  const folder = folderConfig(process.cwd());
  if (folder !== null && path.resolve(folder) !== path.resolve(choice.file)) {
    const message =
      `${choice.file} is named, but this folder has ${folder}: run the build from another folder, ` +
      "or name the folder's configuration";
    throw configProblem('CONFIG_CONFLICT', message);
  }
  return choice.file;
}

/** The secret check of a build. */
export async function siteSecrets(configFlag: string | undefined, env = process.env): Promise<SiteSecrets> {
  const file = chosenConfiguration(configFlag, env);
  if (file === null) return { leaksSecret: null, summary: 'no secret check: no site configuration here' };
  const names = credentialNames(await effectiveConfiguration(file, env));
  const values = [...new Set(await resolvedValues(names, env))];
  const summary = `secret check: ${values.length} credential value(s) of ${file}`;
  return { leaksSecret: secretMatcher(values), summary };
}
