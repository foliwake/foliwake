// The site an eligibility command works on: its configuration, its store, and its storage binding checked
// before anything is read, as every operation on a site's storage does (src/sites/context.ts).
import { loadProject } from '../cli/config-file.js';
import { type CredentialedSite, selectSite } from '../sites/config.js';
import { createSiteContext } from '../sites/context.js';
import type { Store } from '../store/types.js';

export interface EligibilitySite {
  site: CredentialedSite;
  store: Store;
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
  return { site, store: context.store, close: () => context.close() };
}
