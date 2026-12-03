// Which credential names the sources of the sites use, and which sites a grant administers.
import { type CredentialProvider, credentialProviderFor } from '../../credentials/provider.js';
import { CoreFailure } from '../errors.js';
import { requireSiteAccess } from '../grants.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import type { CoreContext } from '../trpc.js';

export interface CredentialUse {
  name: string;
  site: string;
  source: string;
  field: string;
}

/** The resolver of this runtime: its own (Foliwake Cloud), else the one of this process. */
export function credentialsOfRuntime(runtime: CoreRuntime): CredentialProvider {
  return runtime.credentials ?? credentialProviderFor(process.env);
}

async function mayAdminister(ctx: CoreContext, site: CoreSite): Promise<boolean> {
  try {
    await requireSiteAccess(ctx, site.id, 'site.admin');
    return true;
  } catch (error) {
    if (error instanceof CoreFailure) return false;
    throw error;
  }
}

/** The sites whose sources this grant may change. */
export async function administeredSites(ctx: CoreContext): Promise<CoreSite[]> {
  const sites = await ctx.runtime.sites();
  const allowed = await Promise.all(sites.map((site) => mayAdminister(ctx, site)));
  return sites.filter((_, index) => allowed[index]);
}

/** Every credential reference of the sources of these sites. A site whose settings do not load has none. */
export async function credentialUses(runtime: CoreRuntime, sites: readonly CoreSite[]): Promise<CredentialUse[]> {
  const uses: CredentialUse[] = [];
  for (const site of sites) {
    const settings = await runtime.siteSettings(site.id).catch(() => null);
    for (const source of settings?.sources ?? []) {
      for (const [field, name] of Object.entries(source.credentials))
        uses.push({ name, site: site.id, source: source.id, field });
    }
  }
  return uses;
}
