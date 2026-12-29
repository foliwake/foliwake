// The configuration of the server whose data folder this is, with its sites, read without writing anything: the loader
// of the server itself makes a missing site database, migrates it and sets its modes. A configuration or a database that
// is missing is an error, never a server without sites.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type ProjectConfig, parseProjectConfig } from '../../sites/config.js';
import { serverDatabaseFile } from '../../sites/store/open.js';
import type { JsonObject } from '../../sites/store/types.js';
import { serverSettingsOf, storedSitesProblems } from '../../sites/stored-project.js';
import { CONFIG_FILE } from '../one-port/first-start.js';
import { DataBackupError } from './data-files.js';

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readConfiguration(file: string): JsonObject {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new DataBackupError(`${file} cannot be read.`);
    throw new DataBackupError(`${path.dirname(file)} is not the data folder of a server (no ${CONFIG_FILE}).`);
  }
  if (!isObject(raw) || storedSitesProblems(raw).length > 0) throw new DataBackupError(`${file} is not valid.`);
  return raw;
}

/** `sitesIn`: the entries of the sites in the server's database at a path; it throws when there is none. */
export async function readServerProject(dataDir: string, sitesIn: (file: string) => unknown[]): Promise<ProjectConfig> {
  const file = path.join(dataDir, CONFIG_FILE);
  const raw = readConfiguration(file);
  const isStored = raw.siteStore !== undefined;
  const composed = isStored ? { ...serverSettingsOf(raw), sites: sitesIn(serverDatabaseFile(file)) } : raw;
  try {
    return await parseProjectConfig({ raw: composed, file, allowNoSites: isStored });
  } catch {
    // Its own words may quote the values of the configuration; the server says them when it starts.
    throw new DataBackupError(`${file}, with the sites of the server, is not a valid configuration.`);
  }
}

/** Where the server puts new sites: the endpoint, and the bucket with `{org}` and `{site}` in it; null: nowhere. */
export function readDefaultStorage(dataDir: string): { endpoint: string; bucket: string } | null {
  const { provisioning } = readConfiguration(path.join(dataDir, CONFIG_FILE));
  const storage = isObject(provisioning) ? provisioning.storage : undefined;
  if (!isObject(storage) || typeof storage.endpoint !== 'string' || typeof storage.bucket !== 'string') return null;
  return { endpoint: storage.endpoint, bucket: storage.bucket };
}
