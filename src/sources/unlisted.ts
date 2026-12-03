// Scoped listing (F1): a requested scope of a plugin that can list items by ID
// (`capabilities.scopedListing`) does not list the whole source. The plugin is asked for the named
// items only; when it answers with `ScanHandle.listed: 'scope'`, every other item of the base is
// kept as it is, UNLISTED: not read, not confirmed by a fingerprint, so not verified for a live
// publication (notRereadItems; a publish of such a page syncs it by ID first, publish-resync.ts).
//
// A requested item the plugin does not list is gone (removed, as a full listing would show it).
// Anything that would need an unlisted item read (a fallback of the scope plan, a kept page that
// links to a changed path) asks for the complete listing instead (RelistNeeded): the acquisition
// starts again with `{ kind: 'all' }`, so a partial listing never decides more than it saw.
import type { ItemDescriptor, ScanHandle, ScanScope } from './plugin-api.js';
import type { ScopePlan } from './scope-plan.js';

/** Thrown inside a scoped-listing acquisition when the complete listing is needed after all. */
export class RelistNeeded extends Error {
  constructor(readonly why: string) {
    super(`a complete listing is needed: ${why}`);
  }
}

/** What beginScan is asked for: the requested items when the plugin can list them alone, else everything. */
export function scanScopeOf(plan: ScopePlan | null, requested: readonly string[] | null, scopedListing: boolean | undefined, authoringDefault: string | null): ScanScope {
  if (!plan || !plan.requested || !plan.incremental || scopedListing !== true) return { kind: 'all' };
  if (!requested || requested.length === 0) return { kind: 'all' };
  // A changed default dialect reads every item (incrementalProblem): that needs the complete listing.
  if ((plan.record.fingerprints?.authoring_default ?? null) !== authoringDefault) return { kind: 'all' };
  return { kind: 'items', nativeIds: [...requested] };
}

/** Whether the scan listed only the scope's items (the others are kept unlisted). */
export function listedScopeOnly(asked: ScanScope, scan: ScanHandle, plan: ScopePlan | null): boolean {
  if (asked.kind !== 'items' || scan.listed !== 'scope') return false;
  if (!plan || plan.baseline.manifest.binding !== scan.binding) throw new RelistNeeded('the upstream binding is not the base snapshot\'s');
  return true;
}

/**
 * The base's items the scan did not list and the scope did not name, as the descriptors a listing
 * would have given (their base revision, document path and recorded fingerprint).
 */
export function unlistedItems(plan: ScopePlan, requested: readonly string[], seen: ReadonlySet<string>): ItemDescriptor[] {
  const named = new Set(requested);
  const fingerprints = plan.record.fingerprints?.items ?? {};
  return plan.baseline.manifest.items
    .filter((item) => !seen.has(item.native_id) && !named.has(item.native_id))
    .map((item) => ({ nativeId: item.native_id, revision: item.revision, path: item.document, fingerprint: fingerprints[item.native_id] ?? null }));
}

/** Throws RelistNeeded when `ids` name an unlisted item (it cannot be read from this scan). */
export function refuseUnlisted(unlisted: ReadonlySet<string>, ids: readonly string[], why: string): void {
  if (ids.some((id) => unlisted.has(id))) throw new RelistNeeded(why);
}
