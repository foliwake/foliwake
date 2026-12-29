// The sources of a loaded site without those taken out of it for good (src/sources/retirement.ts). The removal is
// decided by the site's state database, so settings that still name such a source (the removal has not come to them
// yet, or an older copy of them was restored) do not bring it back: whoever loads the site never sees it.
//
// Two lists are left as they are, for the check under the state lease to refuse them (SOURCE_RETIRED): one that
// names nothing else, and one of which only a local folder would remain, because such a site drops its page ledger.
// So is every list when the state database cannot be read: loading the settings, and with it delivery, never fails
// for that.
import { needsLedger } from '../sources/bound-sources.js';
import type { RetiredSource } from '../sources/identity-schema.js';
import { readRetiredFile } from '../sources/retirement.js';
import type { Site } from './config-types.js';

async function retiredOf(site: Site): Promise<RetiredSource[]> {
  // A site with one local folder has no ledger, and nothing of it is ever retired.
  if (!needsLedger(site.sources)) return [];
  return readRetiredFile(site.dbPath, site.id).catch(() => []);
}

/** `site` with its retired sources left out of `sources` and named in `retired`; the same site when it has none. */
export async function withoutRetiredSources(site: Site): Promise<Site> {
  const retired = (await retiredOf(site)).map((row) => row.source);
  if (retired.length === 0) return site;
  const sources = site.sources.filter(({ id }) => !retired.includes(id));
  const isUsable = sources.length > 0 && needsLedger(sources);
  return { ...site, retired, sources: isUsable ? sources : site.sources };
}
