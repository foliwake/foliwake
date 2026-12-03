// What a client's core runtime is made of, shared by the CLI and the admin: a configured
// site as core sees it, and the read-only publisher `sites.status` reads.
import type { CoreRuntime, CoreSite } from '../core/runtime.js';
import type { CredentialedSite, Site } from '../sites/config.js';
import { sitePrivateValues } from '../sites/private-values.js';
import { openSitePublisher } from './site-content.js';

export function coreSiteOf(config: Site, contentFolder: string | null): CoreSite {
  return { id: config.id, org: config.org, privateValues: sitePrivateValues(config, contentFolder) };
}

/** A publisher that reads no content; `intent: null` is the read-only binding check. */
export async function openStatusReaderOf(config: CredentialedSite): ReturnType<CoreRuntime['openStatusReader']> {
  const { publisher } = await openSitePublisher({ contentRoot: config.contentRoot, sourceRoots: null, config, onProgress: undefined, intent: null });
  return publisher;
}
