// The work of `sites.list`: the sites a grant covers, each with its binding as
// the bucket records it. A site whose store cannot be read stays in the list.
import { optionalPropertyOf, propertyOf } from '../../publish/records.js';
import { readSiteBinding } from '../../sites/binding.js';
import type { Site } from '../../sites/config.js';
import { openStore } from '../../store/index.js';
import { toCoreFailure } from '../errors.js';
import { type Grant, mayAccess, organizationOf } from '../grants.js';
import type { CoreRuntime } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { credentialedSite } from './settings.js';

function isMissingBucket(error: unknown): boolean {
  return optionalPropertyOf(error, 'status') === 404 && /NoSuchBucket/.test(String(propertyOf(error, 'message')));
}

async function bindingText(runtime: CoreRuntime, site: Site): Promise<string> {
  if (site.store === null) return 'none (no storage: a local project)';
  if (site.missingCredentials.length) return 'unreadable: credential variables not set';
  try {
    const { store } = await credentialedSite(runtime, site.id);
    const binding = await readSiteBinding(openStore(store));
    if (!binding) return 'none';
    return `${binding.site}${binding.adopted ? ' (adopted)' : ''}`;
  } catch (error) {
    return isMissingBucket(error) ? 'none (bucket not created yet)' : `unreadable: ${toCoreFailure(error).coreError.code}`;
  }
}

export async function listSites(runtime: CoreRuntime, grant: Grant) {
  const covered = (await runtime.sites()).filter((site) => mayAccess(grant, site));
  const sites = [];
  for (const site of covered) {
    const settings = await runtime.siteSettings(site.id);
    sites.push({
      id: site.id,
      org: organizationOf(site),
      liveHosts: settings.liveHosts,
      previewBaseHost: settings.previewBaseHost,
      // Resolved addresses (src/sites/addresses.ts), the same values the dashboard shows.
      liveUrl: settings.liveUrl ?? '-',
      previewUrl: settings.previewUrl ?? '-',
      branchUrls: settings.addresses.branchUrlPattern ?? '-',
      addresses: `live ${settings.addresses.mode.live}, preview ${settings.addresses.mode.preview}, branch hosts ${settings.addresses.mode.branch}`,
      repository: settings.repository ? scrubberFor(site.privateValues)(settings.repository) : 'local-only',
      binding: await bindingText(runtime, settings),
    });
  }
  return { sites };
}
