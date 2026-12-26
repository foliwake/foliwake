// What the media catalog says now of the items a storage graph shows (src/inspect/items-now.ts), for a caller who may
// read the catalog. It only reads: unlike the catalog's own procedures it probes no store, and the inspection that asks
// has checked the site's binding already. A catalog that cannot be read is an answer, and the reason stays in the log.
import { openSiteCatalog } from '../../catalog/index.js';
import type { ItemsNow } from '../../inspect/items-now.js';
import type { CredentialedSite } from '../../sites/config.js';
import { openStore } from '../../store/index.js';
import { organizationOf, requireGrant } from '../grants.js';
import type { CoreSite } from '../runtime.js';
import type { CoreContext } from '../trpc.js';
import { mayReadCatalog } from './access.js';
import { readableByIds } from './lookup.js';

async function stateOf(site: CoreSite, config: CredentialedSite) {
  const { id, storageTarget, stateDir, dbPath } = config;
  const store = openStore(config.store);
  const catalog = openSiteCatalog({ org: organizationOf(site), id, store, storageTarget, stateDir, dbPath });
  return (await catalog.read()).state;
}

export async function itemsNow(
  ctx: CoreContext,
  site: CoreSite,
  config: CredentialedSite,
  ids: readonly string[],
): Promise<ItemsNow> {
  const grant = requireGrant(ctx.grant);
  if (!mayReadCatalog(grant, site)) return { state: 'not-allowed', items: new Map() };
  try {
    const items = readableByIds({ grant, site }, await stateOf(site, config), ids);
    const now = items.map(({ id, title, path, current }) => [id, { title, path, version: current }] as const);
    return { state: 'read', items: new Map(now) };
  } catch (error) {
    ctx.runtime.logDetail(`storage graph: the media catalog was not read: ${String(error)}`);
    return { state: 'unread', items: new Map() };
  }
}
