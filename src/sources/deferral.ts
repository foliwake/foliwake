// Deferred pages of an incremental sync: one file that is
// still being saved upstream does not fail the whole update.
//
// A page whose read fails with a retryable SOURCE_CHANGED (the plugin read it
// again and its listing and bytes still disagree) is kept at its version in
// the selected snapshot, exactly as a retained page, when that snapshot holds
// it under the same page ID; every other change of the sync is taken. The
// kept page is NOT verified by this sync (neither read nor confirmed), so a
// live publication of it is refused (SOURCE_PAGE_NOT_REREAD) until a later
// sync reads it; preview shows its previous version. The attempt carries a
// SOURCE_ITEM_DEFERRED warning per such page. A new page (no previous
// version), a requested scope, or a sync without an incremental base is never
// deferred: the error rejects the sync as before. A sync whose fingerprints cannot keep anything
// (every page unsettled, a one-page source) still defers: the base was accepted as compatible.
import type { ScopePlan } from './scope-plan.js';
import type { PageResult, SourceDiagnostic } from './plugin-api.js';
import type { SnapshotItem } from './snapshots.js';

/** The warning code of a page kept at its previous version because its source file was still changing. */
export const DEFERRED_CODE = 'SOURCE_ITEM_DEFERRED';

/**
 * The base a sync may defer pages to: the incremental plan as accepted (same plugin, version, settings,
 * credentials and upstream binding), whatever later decides that fingerprints cannot keep other items
 * (a scan where no item has a fingerprint, e.g. a one-page source whose page is still being saved).
 * Null for a requested scope, without a base, or when the site's default dialect changed since it.
 */
export function deferralBase(plan: ScopePlan | null, authoringDefault: string | null): ScopePlan | null {
  if (plan === null || !plan.incremental || plan.requested) return null;
  // A changed site default dialect makes the base's documents mean something else: nothing is deferred to it.
  return (plan.record.fingerprints?.authoring_default ?? null) === authoringDefault ? plan : null;
}

/**
 * Whether a failed page read may be deferred: a retryable SOURCE_CHANGED of an item the deferral
 * base holds under the same page ID, with its acquisition record entry (what retaining it copies).
 */
export function deferrable(page: PageResult, plan: ScopePlan | null, before: SnapshotItem | undefined, pageId: string): boolean {
  if (page.kind !== 'error' || !page.retryable || page.diagnostic.code !== 'SOURCE_CHANGED') return false;
  if (plan === null || !plan.incremental || plan.requested || before === undefined || before.page_id !== pageId) return false;
  return plan.record.items[before.native_id] !== undefined;
}

/** The attempt's warning for a deferred page (the plugin's own, already redacted, diagnostic). */
export function deferredWarning(diagnostic: SourceDiagnostic): SourceDiagnostic {
  const message = `${diagnostic.message.replace(/\.$/, '')}. Its previous version is kept in this snapshot; it cannot go live until a later sync reads it.`;
  return { ...diagnostic, code: DEFERRED_CODE, severity: 'warning', message };
}

/** The author-facing note of an accepted sync that deferred pages, or '' when it deferred none. */
export function deferredNote(diagnostics: readonly SourceDiagnostic[]): string {
  const deferred = diagnostics.filter((d) => d.code === DEFERRED_CODE);
  if (deferred.length === 0) return '';
  const files = deferred.map((d) => (d.origin?.kind === 'file' ? d.origin.file : d.nativeId ?? '?'));
  const shown = `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}`;
  const advice = 'Wait a moment and update the preview again; publishing is refused until then.';
  return ` Still being saved in the source, shown at the previous version: ${shown}. ${advice}`;
}
