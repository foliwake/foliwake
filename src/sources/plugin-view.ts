// Reading ONE item without a scan, for an author's view of a document (`authors.view`) and its status
// (`authors.locate`): three optional methods of a SourceSession (plugin API v1, additive). Declarations
// only, like plugin-api.ts, which re-exports them. A plugin without readItem is simply not viewable (the
// engine answers VIEW_UNSUPPORTED); it never falls back to a full scan. One without statItem is located
// from its last sync alone.
//
// What a view reads is never stored: no snapshot, no release, no ledger row. Its images are not
// downloaded while the page is read: `readItem` names each by a handle, and `openMedia` fetches one
// when a browser asks for it, from what the plugin kept in its process memory for a short while.
import type { MediaResult, OperationContext, PageResult } from './plugin-api.js';
import type { ReadPageSite } from './plugin-read-site.js';

export interface ReadItemRequest extends ReadPageSite {
  /** The item, as the plugin names it (a Google Docs document: its Drive file ID). */
  nativeId: string;
  /** The page ID the engine gives the page (its own, or a provisional one for a page it does not know yet). */
  pageId: string;
  /** The tab of a document with several tabs (the provider's tab ID); absent or null: its only tab. */
  tab?: string | null;
  /**
   * The revision the engine already holds a rendering of. When the item is still at it, the plugin
   * may answer `unchanged` after its cheapest check if that rendering is safe to reuse.
   */
  knownRevision?: string | null;
  /** Start of the kept content read (Unix milliseconds), for plugins with eventually consistent metadata. */
  knownReadAt?: number | null;
  /**
   * The `viewRevision` of the kept rendering, when its ready page gave one (optional, 2026-11-24). A plugin
   * that gives `viewRevision` should answer `unchanged` only when the item is still at it.
   */
  knownViewRevision?: string | null;
}

/** The approximate display size of a deferred image (the provider's own figure, in CSS pixels). */
export interface MediaSize {
  handle: string;
  width: number;
  height: number;
}

/**
 * A `readPage` result, plus `unchanged`. A ready page's `media` handles are for `openMedia`, not
 * `readMedia`; its bytes were not read. `mediaSizes`: optional sizes of those images by handle.
 * `viewRevision` (optional): an opaque mark of the content the page was made from, finer than `revision`
 * (it changes with every edit at once); the engine keeps it with the rendering and sends it back as
 * `knownViewRevision`. It is for the view's cache only: `revision` keeps its meaning.
 * The ready page must name the item where it lives: `document` is its source-relative path. An item
 * outside the source (another folder, the trash) is `missing`.
 */
export type ItemResult =
  | (Extract<PageResult, { kind: 'ready' }> & { mediaSizes?: MediaSize[]; viewRevision?: string })
  | Exclude<PageResult, { kind: 'ready' }>
  | { kind: 'unchanged'; nativeId: string; revision: string };

export interface OpenMediaRequest {
  /** The item whose page named the handle. */
  nativeId: string;
  handle: string;
}

export interface StatItemRequest {
  /** The item, as the plugin names it: an item of the source's selected snapshot. */
  nativeId: string;
}

/**
 * A `statItem` answer. `current`: the item's revision now, written as the plugin records it in a snapshot
 * (so the engine can compare the two), and whether `readItem` can show it. A missing item or a source
 * problem is a readPage `missing` or `error` result.
 */
export type ItemStat =
  | { kind: 'current'; nativeId: string; revision: string | null; viewable: boolean }
  | Extract<PageResult, { kind: 'missing' | 'error' }>;

export interface ItemReading {
  /** Optional: the page of one item, read now, its images deferred. */
  readItem?(request: ReadItemRequest, op: OperationContext): Promise<ItemResult>;
  /**
   * Optional (with readItem): the image behind a handle a recent readItem of this plugin gave, in
   * this process, for this source and item. An unknown or expired handle is a `SOURCE_ITEM_MISSING`
   * error. The same checks as readMedia: allowed hosts only, image types only, size limits.
   */
  openMedia?(request: OpenMediaRequest, op: OperationContext): Promise<MediaResult>;
  /**
   * Optional: the item's current revision and whether readItem can show it, after the plugin's cheapest
   * check (one metadata request). Nothing else is read. For `authors.locate`, which asks only for items of
   * the source's selected snapshot: it need not prove the item is still in the source.
   */
  statItem?(request: StatItemRequest, op: OperationContext): Promise<ItemStat>;
}
