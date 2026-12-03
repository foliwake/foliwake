// One kept preview entry of a selected-page preview update (moved out of db.ts unchanged; re-exported there).
import type { Digest } from '../shared/canonical.js';
import type { OperationId, SiteReleaseId } from './records.js';

/**
 * Preview `selected`: one entry kept unchanged from the base preview.
 * `prepared_by` names the preview operation that rendered it, as far as this
 * state database knows (null: not recorded here, e.g. another state database
 * or an intent from before this field); it is carried over from update to
 * update, so a retained page is never attributed to a later operation.
 */
export interface RetainedEntry {
  page_id: string;
  path: string;
  /** entryDigest of the entry with its media keys in live form. */
  entry: Digest;
  /** The preview site release it was taken from (the base of this operation). */
  from: SiteReleaseId;
  prepared_by: { operation: OperationId; site_release: SiteReleaseId } | null;
}
