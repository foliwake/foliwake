// The one access check of the media catalog (docs/contracts/media-catalog.md §9). A call first needs the right on the
// site (`openMedia`); then every way to an item, and every place an item is put at, passes `mayUse`. ./lookup.ts is the
// only caller: it alone takes items out of a state. Today the site's right is the whole answer; rules for folders and
// groups go in here, and no caller changes.
import type { CatalogItem, SiteCatalog } from '../../catalog/index.js';
import { openSiteCatalog, unlessMoved } from '../../catalog/index.js';
import type { CredentialedSite } from '../../sites/config.js';
import type { Store } from '../../store/types.js';
import { type Grant, membershipFor, organizationOf, requireGrant, requireSiteAccess } from '../grants.js';
import { roleAllows } from '../permissions.js';
import type { CoreSite } from '../runtime.js';
import { boundStoreFor, readableStoreFor } from '../sites/bound-store.js';
import { credentialedSite } from '../sites/settings.js';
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

/** What the check judges: an item where it is now, or the path an item is to be at. */
export type ItemPlace = Pick<CatalogItem, 'path'>;

/** A test seam, never set by the engine: refuses more than the site's right does, as a rule for folders would. */
export const accessTestHooks: { refuses?: ((place: ItemPlace, action: MediaAction) => boolean) | undefined } = {};

/** Whether the grant may read the catalog of `site` at all: who may be told the names of its items. */
export function mayReadCatalog(grant: Grant, site: CoreSite): boolean {
  if (grant.installation) return true;
  const membership = membershipFor(grant, site);
  return membership !== null && roleAllows(membership.role, membership.live, 'media.read');
}

/** Whether the grant may do `action` to the item of `site` at `place`. */
export function mayUse({ grant, site }: Pick<Media, 'grant' | 'site'>, place: ItemPlace, action: MediaAction) {
  if (accessTestHooks.refuses?.(place, action)) return false;
  if (grant.installation) return true;
  const membership = membershipFor(grant, site);
  return membership !== null && roleAllows(membership.role, membership.live, ACTION_OF[action]);
}

/**
 * The catalog of the site a call names, for a grant that may do `action` there. Settings a storage move has left behind
 * are refused here as inside a write (STORAGE_MOVED). `work`: whether the call writes, where that differs from the
 * right it needs. A query writes nothing, no probe of the storage either.
 */
export async function openMedia(
  ctx: CoreContext,
  siteId: string,
  action: MediaAction,
  work: MediaAction = action,
): Promise<Media> {
  const site = await requireSiteAccess(ctx, siteId, ACTION_OF[action]);
  const config = await credentialedSite(ctx.runtime, site.id);
  const open = work === 'read' ? readableStoreFor : boundStoreFor;
  const { store } = await unlessMoved(config, () => open(config));
  const { storageTarget, stateDir, dbPath, lockWaitMs } = config;
  const org = organizationOf(site);
  const catalog = openSiteCatalog({ org, id: site.id, store, storageTarget, stateDir, dbPath, lockWaitMs });
  return { grant: requireGrant(ctx.grant), site, config, store, catalog };
}
