// The coded errors of the engine about a site's content sources.

import { systemErrorText } from '../shared/system-errors.js';

/** Engine-side source codes (§9) next to the plugin codes of @foliwake/plugin-api. */
export type EngineSourceCode =
  | 'SOURCE_CONFIG_INVALID'
  | 'SOURCE_PLUGIN_UNAVAILABLE'
  | 'SOURCE_API_INCOMPATIBLE'
  | 'SOURCE_UNKNOWN'
  | 'SOURCE_NOT_SYNCED'
  /** The folder of a local Markdown source does not exist or cannot be read (working-folder.ts). */
  | 'SOURCE_FOLDER_MISSING'
  | 'SOURCE_PATH_NOT_OWNED'
  | 'SOURCE_PATH_CONFLICT'
  | 'SOURCE_OWNERSHIP_OVERLAP'
  | 'SOURCE_SYNC_FAILED'
  | 'SOURCE_SYNC_REJECTED'
  | 'SOURCE_ID_CONFLICT'
  | 'SOURCE_IDENTITY_UNVERIFIED'
  | 'SOURCE_BOUND_ID_REMOVED'
  | 'SOURCE_BOUND_PLUGIN_CHANGED'
  | 'SOURCE_BINDING_CHANGED'
  | 'SOURCE_MEDIA_INCOMPLETE'
  | 'SOURCE_OWNERSHIP_UNACCEPTED'
  | 'SOURCE_PUBLISHED_PATH_CONFLICT'
  | 'SOURCE_STATE_MISSING'
  | 'SOURCE_STATE_STALE'
  | 'SOURCE_FOREIGN_STATE'
  | 'SOURCE_IDENTITY_MISMATCH'
  | 'SOURCE_PROVENANCE_MISSING'
  | 'SOURCE_PROVENANCE_INVALID'
  | 'SOURCE_HISTORY_LIMIT'
  /** A source removed for good is still among the sources of this work (retirement.ts). */
  | 'SOURCE_RETIRED'
  /** Only a local folder would be left on a site with a page ledger, and such a site keeps none. */
  | 'SOURCE_ONLY_FOLDER_LEFT'
  /** A release was made after a source had been removed for good, and the state database does not know it. */
  | 'SOURCE_RETIREMENT_LOST'
  /** A snapshot asked for by its ID is not there any more: old ones are removed (snapshot-gc.ts). */
  | 'SOURCE_SNAPSHOT_GONE'
  /** A snapshot's folder is there without its manifest: something else than the cleanup removed it. */
  | 'SOURCE_SNAPSHOT_DAMAGED'
  /** The selected snapshots kept changing while a preview/publication pinned its content (nothing was changed). */
  | 'SOURCE_SELECTION_CHANGED'
  /**
   * W5: a page selected for live publication was kept from the base snapshot by a scoped update, not read again
   * (nothing was changed).
   */
  | 'SOURCE_PAGE_NOT_REREAD'
  /**
   * `--content` on a site whose sources need the page ledger (reservation, ownership, published-path and
   * stale-source checks).
   */
  | 'SOURCE_CONTENT_OVERRIDE_REFUSED'
  /** Site code that reads collections from documents, which this site cannot keep private (document-roots.ts). */
  | 'COLLECTION_CONFIG_INVALID'
  | 'COLLECTION_DOCUMENTS_OFF'
  | 'COLLECTION_DOCUMENTS_MISSING'
  | 'COLLECTION_NEEDS_SYNC'
  | 'COLLECTION_SOURCE_UNKNOWN';

/** `message` may name folders of this computer; `shown` is the text for answers that leave it (src/core/errors.ts). */
export class SourceError extends Error {
  readonly code: EngineSourceCode;
  readonly shown: string | null;

  constructor(code: EngineSourceCode, message: string, shown: string | null = null) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
    this.shown = shown;
  }
}

/**
 * The text of an error for someone who does not sit at this computer: without the folders `message` may name. Of an
 * error of the file system only its code and call are told.
 */
export function messageForOthers(error: Error): string {
  if (error instanceof SourceError) return error.shown ?? error.message;
  const told = systemErrorText(error);
  if (told === null) return error.message;
  return `A file or folder of the server could not be read or written (${told}); its log says which.`;
}
