// A local project (audit of 2026-11-18, A1/A2/A6): a site entry in a developer's folder that names no
// `storage`. It is what `foliwake dev`, `page check` and local rendering need: the site code, its
// content sources, nothing of the installation. Its id, state folder and hosts get defaults; it has no
// bucket, so no key variables and nothing to send. Commands that write a bucket or read releases from
// it refuse such a site (SiteHasNoStorageError): preview and publication run against a server.
// A server's own file (installation `addresses`, `provisioning`, a site store) keeps full entries.
import { BRAND } from '@foliwake/release-formats/brand';

import type { CredentialedSite, Site } from './config.js';

/** The id of a local project entry that names none. */
export const LOCAL_SITE_ID = 'site';
/** The state folder of a local project entry that names none (relative to the file). */
export const LOCAL_STATE_DIR = `./.${BRAND.command}`;

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** True for a parsed configuration that may list local project entries: not a server's file. */
function allowsLocalProjects(raw: JsonObject): boolean {
  return raw.addresses === undefined && raw.provisioning === undefined && raw.siteStore === undefined;
}

/** True when `site` (one parsed entry of `sites`) is a local project entry: no `storage`. */
export function isLocalProjectEntry(site: unknown): boolean {
  return isObject(site) && site.storage === undefined;
}

/** A local project entry with its defaults where it names nothing; any other entry as it is. */
function withLocalDefaults(site: unknown): unknown {
  if (!isObject(site) || !isLocalProjectEntry(site)) return site;
  const id = site.id ?? LOCAL_SITE_ID;
  const name = typeof id === 'string' ? id : LOCAL_SITE_ID;
  const hosts = { liveHosts: [`${name}.localhost`], previewBaseHost: `preview.${name}.localhost` };
  return { stateDir: LOCAL_STATE_DIR, ...hosts, ...site, id };
}

/**
 * The parsed configuration with the defaults of its local project entries filled in. A server's file,
 * or a caller that wants full entries only (`allowed` false: stored sites, the dashboard), gets it as
 * it is. The file itself is never rewritten.
 */
export function withLocalProjectDefaults(raw: unknown, allowed: boolean): unknown {
  if (!allowed || !isObject(raw) || !allowsLocalProjects(raw) || !Array.isArray(raw.sites)) return raw;
  return { ...raw, sites: raw.sites.map(withLocalDefaults) };
}

/** True when an entry of `raw` may leave out `storage` (see withLocalProjectDefaults). */
export function storageOptional(raw: JsonObject, allowed: boolean): boolean {
  return allowed && allowsLocalProjects(raw);
}

/** True for a site with storage whose key variables are all set (what assertCredentials() lets through). */
export function hasUsableStorage(site: Site): site is CredentialedSite {
  return site.store !== null && site.missingCredentials.length === 0;
}

/** A command that needs the site's bucket was given a local project entry. */
export class SiteHasNoStorageError extends Error {
  readonly code = 'SITE_HAS_NO_STORAGE';

  constructor(siteId: string) {
    const c = BRAND.command;
    super(
      `Site "${siteId}" of this project configuration has no storage: locally it serves \`${c} dev\` and ` +
        `\`${c} page check\`. Preview and publication run on a server: pass --server <address>, or link ` +
        `this folder to a site with \`${c} site link\`.`,
    );
    this.name = 'SiteHasNoStorageError';
  }
}
