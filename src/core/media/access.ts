// The one access check of the media catalog (docs/contracts/media-catalog.md §9). A call first needs the right on the
// site (`openMedia`); then every way to an item passes `mayUse` with the item itself: a name, an alias or an id is
// resolved first. Today the site's right is the whole answer; rules for folders and groups go in here, and no caller
// changes.
import type { CatalogItem, SiteCatalog } from '../../catalog/index.js';
import { openSiteCatalog } from '../../catalog/index.js';
import type { CredentialedSite } from '../../sites/config.js';
import type { Store } from '../../store/types.js';
import { type Grant, membershipFor, organizationOf, requireGrant, requireSiteAccess } from '../grants.js';
import { roleAllows } from '../permissions.js';
import type { CoreSite } from '../runtime.js';
import { boundStoreOf } from '../sites/bound-store.js';
import type { CoreContext } from '../trpc.js';

export type MediaAction = 'read' | 'write';

const ACTION_OF = { read: 'media.read', write: 'media.write' } as const;

/** The catalog of a site as one call uses it: who asks, for what, and where the bytes are. */
export interface Media {
  grant: Grant;
  site: CoreSite;
  config: CredentialedSite;
  store: Store;
  catalog: SiteCatalog;
}

/** Whether the grant may do `action` to `item` of `site`. */
export function mayUse({ grant, site }: Pick<Media, 'grant' | 'site'>, _item: CatalogItem, action: MediaAction) {
  if (grant.installation) return true;
  const membership = membershipFor(grant, site);
  return membership !== null && roleAllows(membership.role, membership.live, ACTION_OF[action]);
}

/** The catalog of the site a call names, for a grant that may do `action` there. */
export async function openMedia(ctx: CoreContext, siteId: string, action: MediaAction): Promise<Media> {
  const site = await requireSiteAccess(ctx, siteId, ACTION_OF[action]);
  const { config, store } = await boundStoreOf(ctx.runtime, site);
  const { storageTarget, stateDir, dbPath, lockWaitMs } = config;
  const org = organizationOf(site);
  const catalog = openSiteCatalog({ org, id: site.id, store, storageTarget, stateDir, dbPath, lockWaitMs });
  return { grant: requireGrant(ctx.grant), site, config, store, catalog };
}
