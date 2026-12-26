// What the media catalog says now of the items a storage graph shows (src/inspect/items-now.ts), for a caller who may
// read the catalog. It is read through the inspection that asks, in its time. A catalog that cannot be read is an
// answer, and the reason stays in the log.
import { readCatalogWithin } from '../../catalog/index.js';
import type { CatalogReading, ItemsNow } from '../../inspect/items-now.js';
import { organizationOf, requireGrant } from '../grants.js';
import type { CoreSite } from '../runtime.js';
import type { CoreContext } from '../trpc.js';
import { mayReadCatalog } from './access.js';
import { readableByIds } from './lookup.js';

export async function itemsNow(
  ctx: CoreContext,
  site: CoreSite,
  ids: readonly string[],
  { reads, withinMs }: CatalogReading,
): Promise<ItemsNow> {
  const grant = requireGrant(ctx.grant);
  if (!mayReadCatalog(grant, site)) return { state: 'not-allowed', items: new Map() };
  try {
    const { state } = await readCatalogWithin({ org: organizationOf(site), site: site.id }, reads, withinMs);
    const items = readableByIds({ grant, site }, state, ids);
    const now = items.map(({ id, title, path, current }) => [id, { title, path, version: current }] as const);
    return { state: 'read', items: new Map(now) };
  } catch (error) {
    ctx.runtime.logDetail(`storage graph: the media catalog was not read: ${String(error)}`);
    return { state: 'unread', items: new Map() };
  }
}
