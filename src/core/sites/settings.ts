import { type CredentialedSite, type Site, assertCredentials } from '../../sites/config.js';
import type { CoreRuntime } from '../runtime.js';

/** A site's settings for work that uses its store or state: refused when its credential variables are not set. */
export async function credentialedSite(runtime: CoreRuntime, siteId: string): Promise<CredentialedSite> {
  const site = await runtime.siteSettings(siteId);
  assertCredentials({ file: site.configFile }, site);
  return site;
}

/**
 * A site's settings for work on this computer that reads no store (`content.validate`): a local project
 * (no storage) as it is; a site with storage refused like credentialedSite() when its keys are not set.
 */
export async function workspaceSite(runtime: CoreRuntime, siteId: string): Promise<Site> {
  const site = await runtime.siteSettings(siteId);
  if (site.store === null) return site;
  assertCredentials({ file: site.configFile }, site);
  return site;
}
