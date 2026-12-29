// The work of `sites.get`, `sites.update` and `sites.history` over the site
// database (CoreRuntime.siteEntries). An organisation admin sees and edits the
// site's own settings; where its code, state and bucket live, and which
// organisation owns it, are the installation's (SERVER_FIELDS), and so are
// server paths, operator settings and other sites' credentials (tenant-rules.ts)
// and hosts outside the site's managed addresses (address-rules.ts).
import { isDeepStrictEqual } from 'node:util';

import { ConfigError } from '../../sites/config.js';
import { DEFAULT_ORG } from '../../sites/org.js';
import { refuseSecretPart } from '../../sites/repository.js';
import { SiteWriteError } from '../../sites/site-writes.js';
import { loadRegistry } from '../../sources/registry.js';
import type { JsonObject } from '../../sites/store/types.js';
import { CoreFailure, refusal } from '../errors.js';
import type { Grant } from '../grants.js';
import type { CoreRuntime, CoreSite, SiteEntries } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import type { SiteEntry, SiteHistory } from './entry-schema.js';
import { refuseAddressClaims } from './address-rules.js';
import { followRepository, repositoryOf } from './repository-origin.js';
import { refuseOrganisationOverreach } from './tenant-rules.js';

/** Top-level keys only the installation sees and sets: paths on the server and the bucket. */
export const SERVER_FIELDS = ['code', 'stateDir', 'storage'] as const;
/** Never changed once the site exists (the admin's BOUND_FIELDS): its bucket and state are bound to it. */
const BOUND = [['storage', 'endpoint'], ['storage', 'bucket'], ['stateDir']] as const;

const at = (entry: JsonObject, keys: readonly string[]): unknown => keys.reduce<unknown>((value, key) => (value && typeof value === 'object' ? (value as JsonObject)[key] : undefined), entry);

async function entriesOf(runtime: CoreRuntime): Promise<SiteEntries> {
  if (!runtime.siteEntries || !(await runtime.siteEntries.available())) throw refusal('SITES_IN_FILE', 'refused', 'The sites of this configuration are listed in its file (a local project); edit the file.');
  return runtime.siteEntries;
}

async function storedOf(runtime: CoreRuntime, siteId: string) {
  const stored = await (await entriesOf(runtime)).get(siteId);
  if (!stored) throw refusal('SITE_UNKNOWN', 'not_found', 'There is no such site.');
  return stored;
}

function withoutServerFields(entry: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !(SERVER_FIELDS as readonly string[]).includes(key)));
}

export async function getSiteEntry(runtime: CoreRuntime, grant: Grant, siteId: string): Promise<SiteEntry> {
  const stored = await storedOf(runtime, siteId);
  const shown = grant.installation;
  return { site: stored.id, org: stored.org, revision: stored.revision, updatedAt: new Date(stored.updatedAt).toISOString(), entry: shown ? stored.entry : withoutServerFields(stored.entry), serverFields: shown ? 'shown' : 'hidden' };
}

const orgOf = (entry: JsonObject): string => (typeof entry.org === 'string' ? entry.org : DEFAULT_ORG);

/**
 * A site's organisation never changes, not even by the installation: its bucket name, branch hosts and the
 * folders linked to it (`.foliwake/connection.json`) name it. Moving a site is deleting and creating it again.
 */
function refuseOrganisationChange(current: JsonObject, requested: JsonObject): void {
  if (!('org' in requested) || orgOf(requested) === orgOf(current)) return;
  const message =
    "A site's organisation cannot change: its bucket, branch addresses and linked folders name it. " +
    'Delete the site (`site delete`) and create it again in the other organisation.';
  throw refusal('SITE_ORG_FIXED', 'refused', message);
}

// The entry to store: an organisation admin's with the server's fields as they are.
async function nextEntry(
  runtime: CoreRuntime,
  grant: Grant,
  siteId: string,
  current: JsonObject,
  requested: JsonObject,
): Promise<JsonObject> {
  if (grant.installation) {
    refuseOrganisationChange(current, requested);
    if (repositoryOf(requested) !== repositoryOf(current)) refuseSecretPart(repositoryOf(requested));
    for (const keys of BOUND) {
      if (!isDeepStrictEqual(at(current, keys), at(requested, keys))) throw refusal('FIELD_BOUND', 'refused', `"${keys.join('.')}" cannot change for an existing site: its bucket and state are bound to it.`);
    }
    return 'org' in requested || !('org' in current) ? requested : { ...requested, org: current.org };
  }
  for (const key of [...SERVER_FIELDS, 'org']) {
    if (key in requested && !isDeepStrictEqual(requested[key], current[key])) throw refusal('FIELD_SERVER_OWNED', 'forbidden', `"${key}" is set by the installation, not by the organisation.`);
  }
  refuseOrganisationOverreach(siteId, current, requested, await loadRegistry());
  refuseAddressClaims(current, requested, (await runtime.addressDefaults?.()) ?? null);
  const kept = Object.fromEntries([...SERVER_FIELDS, 'org'].filter((key) => key in current).map((key) => [key, current[key]]));
  return { ...requested, ...kept };
}

function failureOf(error: unknown, site: CoreSite): unknown {
  if (error instanceof SiteWriteError) {
    const category = error.code === 'SITE_CONFLICT' || error.code === 'SITE_EXISTS' ? 'conflict' : error.code === 'SITE_UNKNOWN' ? 'not_found' : 'invalid';
    return new CoreFailure({ code: error.code, category, retryable: error.code === 'SITE_CONFLICT', message: error.message }, error);
  }
  if (error instanceof ConfigError) {
    // The caller wrote the entry; the problems name its fields. Paths and the bucket stay hidden.
    const scrub = messageScrub(scrubberFor(site.privateValues));
    const fields = error.problems.map((problem) => ({ path: '', message: scrub(problem) }));
    const message = 'The site settings have problems; nothing was saved.';
    const problem = { code: 'SITE_CONFIG_INVALID', category: 'invalid', retryable: false, message, fields } as const;
    return new CoreFailure(problem, error);
  }
  return error;
}

export async function updateSiteEntry(runtime: CoreRuntime, grant: Grant, site: CoreSite, input: { site: string; expect: { revision: number }; entry: JsonObject }) {
  const stored = await storedOf(runtime, input.site);
  if (stored.revision !== input.expect.revision) throw new CoreFailure({ code: 'SITE_CONFLICT', category: 'conflict', retryable: true, message: `The site is at revision ${stored.revision}, not ${input.expect.revision}: it changed since it was read. Read it again and repeat the change.` });
  const entry = await nextEntry(runtime, grant, input.site, stored.entry, { ...input.entry, id: input.site });
  try {
    const { revision } = await (await entriesOf(runtime)).update(input.site, entry, { expectRevision: input.expect.revision, actor: grant.principal });
    await followRepository(runtime, input.site, stored.entry, entry);
    return { site: input.site, revision };
  } catch (error) {
    throw failureOf(error, site);
  }
}

const changedKeys = (before: JsonObject | null, after: JsonObject): string[] =>
  [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])].filter((key) => !isDeepStrictEqual(before?.[key], after[key])).sort();

/** Which settings each change touched (names, not values: an organisation admin reads it too). */
export async function siteHistory(runtime: CoreRuntime, input: { site: string; limit: number }): Promise<SiteHistory> {
  await storedOf(runtime, input.site);
  const revisions = await (await entriesOf(runtime)).history(input.site, input.limit + 1);
  return {
    site: input.site,
    revisions: revisions.slice(0, input.limit).map((each, i) => ({ revision: each.revision, at: new Date(each.at).toISOString(), actor: each.actor, action: each.action, changed: changedKeys(revisions[i + 1]?.entry ?? null, each.entry) })),
  };
}
