// A project configuration read without writing anything. The usual loader (config.ts) makes a missing database of
// sites, migrates it and sets its modes; a command that promises to change nothing reads it here instead.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { readStoredSites } from '../tabular/stored-sites.js';
import { ConfigError, type ProjectConfig, type Site, parseProjectConfig } from './config.js';
import { LOCAL_SITE_ID } from './local-project.js';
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

interface RawProject {
  file: string;
  raw: unknown;
  /** From the server's database, which may have no sites yet. */
  isStored: boolean;
}

/** The configuration with its sites, from the file or from the server's database, which must exist. */
async function readRaw(name: string): Promise<RawProject> {
  const file = path.resolve(name);
  const raw = await readJson(file);
  if (!isObject(raw) || raw.siteStore === undefined) return { file, raw, isStored: false };
  const problems = storedSitesProblems(raw);
  if (problems.length > 0) throw new ConfigError(file, problems);
  const sites = readStoredSites(serverDatabaseFile(file));
  return { file, raw: { ...serverSettingsOf(raw), sites }, isStored: true };
}

const parse = ({ file, raw, isStored }: RawProject): Promise<ProjectConfig> =>
  parseProjectConfig(isStored ? { raw, file, allowNoSites: true } : { raw, file });

/** The project of a configuration file with all its sites. */
export const readProjectReadOnly = async (file: string): Promise<ProjectConfig> => parse(await readRaw(file));

/** One site; null: there is none with this ID. What is wrong with the entry of another site does not matter. */
export async function readSiteReadOnly(file: string, id: string): Promise<Site | null> {
  const project = await readRaw(file);
  if (!isObject(project.raw) || !Array.isArray(project.raw.sites)) return (await parse(project)).sites.get(id) ?? null;
  const own = project.raw.sites.filter((entry) => isObject(entry) && (entry.id ?? LOCAL_SITE_ID) === id);
  if (own.length === 0) return null;
  const { sites } = await parse({ ...project, raw: { ...project.raw, sites: own } });
  return sites.get(id) ?? null;
}
