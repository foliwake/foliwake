// A server configuration whose sites live in the database.
// The file keeps the server's own settings (version, listeners, cache, addresses,
// provisioning, `siteStore`); the sites come from the store. Composed, they are
// exactly what a file with `sites` was, so one loader validates both.
import { type SiteStoreSetting, openSiteStore, serverDatabaseFile, siteStoreProblems } from './store/open.js';
import type { JsonObject, StoredSite } from './store/types.js';

const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

export interface StoredSites {
  /** The file's content with `sites` from the store and without `siteStore`. */
  raw: unknown;
  siteStore: SiteStoreSetting | null;
  /** The store revision `raw.sites` was read at; null for a file that lists its sites. */
  sitesRevision: number | null;
  /** Stored rows, for whoever edits them (admin); empty for a file that lists its sites. */
  stored: StoredSite[];
}

/** Problems that make the file unusable as a server configuration with a site store. */
export function storedSitesProblems(raw: JsonObject): string[] {
  const problems = siteStoreProblems(raw.siteStore);
  if (raw.siteStore !== undefined && raw.sites !== undefined) {
    problems.push('"sites" and "siteStore" together: the sites of this server are in its database; a server file names "siteStore" and lists no "sites"');
  }
  return problems;
}

/** The server's own settings of a parsed file: everything but `sites` and `siteStore`. */
export function serverSettingsOf(raw: JsonObject): JsonObject {
  const { sites: _sites, siteStore: _store, ...rest } = raw;
  return rest;
}

export function siteStoreSettingOf(raw: unknown, configFile: string): SiteStoreSetting | null {
  return isObject(raw) && raw.siteStore !== undefined ? { kind: 'sqlite', file: serverDatabaseFile(configFile) } : null;
}

/**
 * The file as the loader sees it. Without `siteStore` it is returned as it is.
 * With it, problems of the setting are returned for the loader to report.
 */
export async function withStoredSites(raw: unknown, configFile: string): Promise<StoredSites | { problems: string[] }> {
  const setting = siteStoreSettingOf(raw, configFile);
  if (!setting || !isObject(raw)) return { raw, siteStore: null, sitesRevision: null, stored: [] };
  const problems = storedSitesProblems(raw);
  if (problems.length) return { problems };
  const { revision, sites } = await openSiteStore(setting).list();
  return { raw: { ...serverSettingsOf(raw), sites: sites.map((site) => site.entry) }, siteStore: setting, sitesRevision: revision, stored: sites };
}
