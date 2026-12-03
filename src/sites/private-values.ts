// The values of a configured site that nothing it answers or logs may show:
// its storage bucket, address and keys, its tokens, and its local folders.
import type { SitePrivateValues } from '../core/runtime.js';
import type { Site } from './config.js';

/** `contentFolder`: a workspace folder that replaces the site's sources for this run, or null. */
export function sitePrivateValues(config: Site, contentFolder: string | null): SitePrivateValues {
  const words = [config.store?.bucket, config.store?.endpoint, config.store?.accessKeyId, config.store?.secretAccessKey, config.previewToken, config.cache.token, config.cache.several?.cloudflare?.token, config.storageTarget];
  const sourceRoots = config.sources.map((source) => source.settings.root).filter((root): root is string => typeof root === 'string');
  const roots = [config.contentRoot, ...sourceRoots, ...(contentFolder ? [contentFolder] : [])];
  return { codeRoot: config.codeRoot, stateDir: config.stateDir, roots, words };
}
