// A project configuration read without writing anything. The usual loader (config.ts) makes a missing database of
// sites, migrates it and sets its modes; a command that promises to change nothing reads it here instead.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { readStoredSites } from '../tabular/stored-sites.js';
import { ConfigError, type ProjectConfig, parseProjectConfig } from './config.js';
import { serverDatabaseFile } from './store/open.js';
import type { JsonObject } from './store/types.js';
import { serverSettingsOf, storedSitesProblems } from './stored-project.js';

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    throw new ConfigError(file, [`cannot read the file (${code ?? message})`]);
  }
}

/** The project of a configuration file, its sites from the file or from the server's database, which must exist. */
export async function readProjectReadOnly(file: string): Promise<ProjectConfig> {
  const absolute = path.resolve(file);
  const raw = await readJson(absolute);
  if (!isObject(raw) || raw.siteStore === undefined) return parseProjectConfig({ raw, file: absolute });
  const problems = storedSitesProblems(raw);
  if (problems.length > 0) throw new ConfigError(absolute, problems);
  const sites = readStoredSites(serverDatabaseFile(absolute));
  return parseProjectConfig({ raw: { ...serverSettingsOf(raw), sites }, file: absolute, allowNoSites: true });
}
