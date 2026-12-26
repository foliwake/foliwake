// What a storage shows of a media catalog (docs/contracts/media-catalog.md §2.4), without reading the catalog itself.
import type { BucketAdmin } from '../../store/bucket-admin.js';
import { CATALOG_PREFIX } from './keys.js';

/** Whether the storage holds any key of a catalog, an opening without genesis included. */
export async function holdsCatalogKey(admin: Pick<BucketAdmin, 'list'>): Promise<boolean> {
  for await (const page of admin.list({ prefix: CATALOG_PREFIX })) if (page.length > 0) return true;
  return false;
}
