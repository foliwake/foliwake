// The site an eligibility command works on: its configuration and its store. Backfill (it writes) checks the
// storage binding first, as every write to a site's storage does (src/sites/context.ts); verify only reads.
// Both read the store's own site.json for the adoption that lets references carry a legacy site name.
import { loadProject } from '../cli/config-file.js';
import { type CredentialedSite, selectSite } from '../sites/config.js';
import { readSiteBinding } from '../sites/binding-records.js';
import { createSiteContext } from '../sites/context.js';
import type { Store } from '../store/types.js';

export interface EligibilitySite {
  site: CredentialedSite;
  store: Store;
  /** The store's own binding (`site.json`) names this site and records it as adopted (`site adopt`). */
  adopted: boolean;
  close(): void;
}

export async function openEligibilitySite(
  config: string | undefined,
  siteId: string | undefined,
  { readOnly = false }: { readOnly?: boolean } = {},
): Promise<EligibilitySite> {
  const site = selectSite(await loadProject(config), siteId);
  const context = await createSiteContext(site, { ensure: true });
  try {
    if (!readOnly) await context.checkBinding({ intent: 'use' });
  } catch (error) {
    context.close();
    throw error;
  }
  const adopted = await storeAdoption(context.store, site.id).catch((error: unknown) => {
    context.close();
    throw error;
  });
  return { site, store: context.store, adopted, close: () => context.close() };
}

/**
 * Whether the store's own binding (`site.json`) names `siteId` and records it as adopted: the only case in which
 * references may carry another, legacy site name. A storage move keeps the flag (storage-move/run.ts).
 */
export async function storeAdoption(store: Pick<Store, 'get'>, siteId: string): Promise<boolean> {
  const binding = await readSiteBinding(store);
  return binding?.site === siteId && binding.adopted === true;
}
