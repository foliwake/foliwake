// Scanning a source (contract §6): beginScan pins what the scan reads and names the upstream,
// listItems returns the items in batches. Item descriptors carry what the engine may decide
// before reading a page (its path, its fingerprint) and display-only facts.

export type ScanScope = { kind: 'all' } | { kind: 'items'; nativeIds: string[] };

export interface ScanHandle {
  scanId: string;
  consistency: 'immutable-revision' | 'observed-current';
  /**
   * immutable-revision: the pinned revision (required); every page and
   * media revision of this scan is this value or null.
   */
  revision: string | null;
  /**
   * Stable identity of the connected upstream, without secrets: e.g. the
   * repository and chosen subfolder, or a Drive folder ID. A branch or commit
   * is a revision, not a binding. null: the plugin has none (a local folder).
   * The engine persists the first accepted binding; a different one blocks
   * sync and page-ID reuse.
   */
  binding: string | null;
  /**
   * Optional (`capabilities.scopedListing`): 'scope' when an items scope was listed ALONE, without the
   * rest of the source; the engine then keeps every other item as its base has it, unlisted and not
   * verified. Absent: the listing is complete (a plugin may list everything for an items scope).
   */
  listed?: 'scope';
}

export interface ItemDescriptor {
  nativeId: string;
  revision: string | null;
  title?: string;
  /**
   * Optional: the item's document path (source-relative posix), when the plugin knows it at discovery; the
   * ready page's `document` must then be exactly this path. With it, the engine applies the source's path
   * mappings before reading (an ignored file is never read) and names a namespaced page ID after the page
   * path (contract §5, "Page identity without `id`"). Absent: decided after the read, as before.
   */
  path?: string;
  /**
   * Optional content fingerprint of every upstream input of the item (contract §6 "Incremental sync"):
   * equal value, same page and media.
   */
  fingerprint?: string | null;
  /**
   * Optional: what `fingerprint` covers, for the check of waiting edits only (`foliwake source pending`). A sync
   * records it and never keeps an item by it: every item listed without `fingerprint` is read.
   */
  editFingerprint?: string | null;
  /**
   * Optional, display only (pending edits, `foliwake source pending`, and diagnostics that name several
   * items for one page path): when the item was last changed upstream (ISO 8601, as the provider reports
   * it). Never stored, never compared: the engine decides by fingerprint and revision.
   */
  modifiedAt?: string | null;
  /**
   * Optional, display only: who changed the item last, as the provider names them. The display name
   * only (never an e-mail address or a photo); untrusted text, cut to 80 characters. Never stored in
   * a snapshot, the state database, traces or logs.
   */
  modifiedBy?: { name: string } | null;
}

export interface ItemBatch {
  items: ItemDescriptor[];
  next: string | null;
  complete: boolean;
}
