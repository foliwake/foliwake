// A site's settings as they would be with another entry, and the installation's local storage place for a
// site. Both read the configuration file (and the site database it names) at the call, through the loader
// every command uses: the candidate is validated with every other site, and its key variables are read
// from the environment exactly as they will be once the entry is written.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { ConfigError, parseProjectConfig, type Site } from './config.js';
import { parseProvisioning, provisioningProblems } from './provisioning.js';
import { isFileEndpoint } from './storage-config.js';
import { localBucketName, type LocalStoragePlace } from './storage-target.js';
import { withStoredSites } from './stored-project.js';
import type { JsonObject } from './store/types.js';

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

async function readRaw(file: string): Promise<JsonObject> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new ConfigError(file, ['cannot read the configuration file']);
  }
  if (!isObject(parsed)) throw new ConfigError(file, ['the configuration is not a JSON object']);
  return parsed;
}

function withEntry(sites: unknown, siteId: string, entry: JsonObject): JsonObject[] {
  const list = Array.isArray(sites) ? (sites as JsonObject[]) : [];
  if (!list.some((site) => site.id === siteId)) throw new Error(`site ${siteId} is not configured`);
  return list.map((site) => (site.id === siteId ? entry : site));
}

/**
 * The settings `siteId` would have with `entry` in place of its own (ConfigError when the rules refuse
 * them). Nothing is written.
 */
export async function candidateSiteSettings(configFile: string, siteId: string, entry: JsonObject): Promise<Site> {
  const file = path.resolve(configFile);
  const stored = await withStoredSites(await readRaw(file), file);
  if ('problems' in stored) throw new ConfigError(file, stored.problems);
  const raw = stored.raw as JsonObject;
  const candidate = { ...raw, sites: withEntry(raw.sites, siteId, entry) };
  const inDatabase = stored.siteStore !== null;
  const project = await parseProjectConfig({ raw: candidate, file, ...(inDatabase ? { allowNoSites: true } : {}) });
  const site = project.sites.get(siteId);
  if (!site) throw new Error(`site ${siteId} is not configured`);
  return site;
}

/**
 * Where a site's storage on this server's disk goes: the provisioning template's local endpoint and its
 * bucket pattern; null when the template names no local folder.
 */
export async function localStoragePlace(
  configFile: string,
  site: { id: string; org?: string | undefined },
): Promise<LocalStoragePlace | null> {
  const raw = await readRaw(path.resolve(configFile));
  if (!isObject(raw.provisioning)) return null;
  if (provisioningProblems(raw.provisioning, isObject(raw.addresses)).length > 0) return null;
  const template = parseProvisioning(raw.provisioning);
  if (!template || !isFileEndpoint(template.storage.endpoint)) return null;
  const org = site.org ?? 'default';
  const pattern = template.storage.bucket.replaceAll('{site}', site.id).replaceAll('{org}', org);
  const bucket = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(pattern) ? pattern : localBucketName(site.id);
  return { endpoint: template.storage.endpoint, bucket };
}
