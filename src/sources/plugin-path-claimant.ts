// Part of the plugin contract (plugin-api.ts, which re-exports it), moved out unchanged: an item that
// claims a page path, as engine diagnostics about one path several items claim list it.

/** One item that claims a page path, as the source shows it. */
export interface PathClaimant {
  /** Source-relative document path (as in the source, e.g. the Drive folder path), or null when unknown. */
  document: string | null;
  nativeId: string;
  /** ItemDescriptor.modifiedAt, or null when the plugin does not report it. */
  modifiedAt: string | null;
  /** The page path it claims. */
  path: string;
}
