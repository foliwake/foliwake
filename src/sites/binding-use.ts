// The binding check of every mutation and read of a bound site (intent `use`): both bindings exist and name this
// site and storage target. It reads the two binding records and the live ref (binding-checks.ts), and nothing else:
// the publisher database is never opened. An absent state binding is refused as it always was; the database could
// only have mattered to `init`.
import { type BindingReads, type BindingReport, readBindings } from './binding-checks.js';
import { type BindingSite, SITE_BINDING_KEY, SiteBindingError } from './binding-records.js';

function notBoundBucket(site: BindingSite, hasLive: boolean): SiteBindingError {
  const adopt = `Run \`foliwake site adopt --site ${site.id}\` to adopt it. Nothing was changed.`;
  const prepare = `Run \`foliwake code prepare --site ${site.id}\` first (it makes release 1). Nothing was changed.`;
  return new SiteBindingError(
    'SITE_NOT_ADOPTED',
    hasLive
      ? `Bucket ${site.store.bucket} holds a published site but is not bound to site "${site.id}". ${adopt}`
      : `Site "${site.id}" is not initialized in bucket ${site.store.bucket} (no ${SITE_BINDING_KEY}). ${prepare}`,
  );
}

function notBoundState(site: BindingSite): SiteBindingError {
  const attach =
    `If this is the site's state directory (for example a new machine or a restored backup), ` +
    `run \`foliwake site adopt --site ${site.id}\` to attach it; otherwise fix "stateDir". Nothing was changed.`;
  return new SiteBindingError(
    'SITE_NOT_ADOPTED',
    `State directory ${site.stateDir} is not bound to site "${site.id}" although its bucket is. ${attach}`,
  );
}

/**
 * Checks that the site may be used, without writing anything. Throws SiteBindingError on refusal, and the error of
 * a failed read as it is. The report's `database` is null: it is never inspected for `use`.
 */
export async function checkUseBinding(reads: BindingReads, site: BindingSite): Promise<BindingReport> {
  const { storeRecord, stateRecord, hasLive } = await readBindings(reads, site);
  if (!storeRecord) throw notBoundBucket(site, hasLive);
  if (!stateRecord) throw notBoundState(site);
  const create = { store: false, state: false };
  return { intent: 'use', store: storeRecord, state: stateRecord, database: null, live: hasLive, create };
}
