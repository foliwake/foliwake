// API types: the lookups of collections in `sites.status` (src/core/channels/collections.ts): the part shown.

/** Records by `<scope>/<key>` or `<key>`: how many, and the first of them. */
export interface ToldRecords {
  count: number;
  keys: string[];
}

/** What publishing the preview would change in one lookup; records null: they cannot be read. */
export interface WaitingCollection {
  name: string;
  /** False: only private fields differ. */
  isPublic: boolean;
  /** The version of the preview was withdrawn on live. */
  isWithdrawn: boolean;
  added: ToldRecords | null;
  removed: ToldRecords | null;
  changed: ToldRecords | null;
}

export interface SiteCollection {
  name: string;
  waiting: WaitingCollection | null;
}
