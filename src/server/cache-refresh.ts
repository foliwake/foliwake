// After the server's engine changed (`foliwake docker update`), cached pages may have been composed by the
// old engine, or answer an address that this one has not (an old sitemap): each site's caches drop all that can change
// (`allMutable`; src/cdn/purger.ts: Varnish BAN by the site's tag, Cloudflare purge by tag). Nothing is published and
// no refresh row is written; a cache that cannot be reached is reported, and the next publication or
// `operation recover` still refreshes what it owes. App subscribers (contract §8.7) come last, after every
// cache answered, with `all: true` and `operation.kind: engine_update` (generation 0: not read here).
import type { HookRelease, Purger } from '../publish/index.js';
import { cachePurger } from '../cdn/purger.js';
import { type CredentialedSite, type Site, loadProjectConfig } from '../sites/config.js';

export interface SiteRefresh {
  site: string;
  /** `none`: the site has no cache to refresh. */
  result: 'refreshed' | 'none' | 'failed';
  /** Why it failed (never a credential: the purgers' own messages name variables only). */
  message?: string;
}

const membersOf = (purger: Purger): readonly Purger[] => purger.members ?? [purger];

function engineUpdate(): HookRelease {
  const operation = { id: `engine_update-${Date.now()}`, kind: 'engine_update' };
  return { generation: 0, siteRelease: null, codeRelease: null, operation };
}

async function refreshSite(site: Site): Promise<SiteRefresh> {
  if (site.missingCredentials.length) {
    return { site: site.id, result: 'failed', message: `credentials not set: ${site.missingCredentials.join(', ')}` };
  }
  const purger = await cachePurger(site as CredentialedSite);
  if (purger === null) return { site: site.id, result: 'none' };
  try {
    for (const member of membersOf(purger)) {
      const release = member.kind === 'app' ? { release: engineUpdate() } : {};
      await member.purge({ site: site.id, urls: [], allHtml: true, allMutable: true, phase: 'final', ...release });
    }
    return { site: site.id, result: 'refreshed' };
  } catch (error) {
    return { site: site.id, result: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

/** Every site of the configuration, one after the other. */
export async function refreshAllHtml(configFile: string): Promise<SiteRefresh[]> {
  const project = await loadProjectConfig({ file: configFile });
  const results: SiteRefresh[] = [];
  for (const site of project.sites.values()) results.push(await refreshSite(site));
  return results;
}
