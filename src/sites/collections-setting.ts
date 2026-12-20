// The site setting `collections` (docs/contracts/structured-content.md §5.5): absent, or `{}` to read the tables of
// the site's collections. With it, pages can show the entities of those collections, in previews and on live.

/** The problems of the setting's value. */
export function collectionsSettingProblems(value: unknown): string[] {
  if (value === undefined) return [];
  const empty = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
  return empty ? [] : ['"collections" must be {} (it turns the reading of collection tables on)'];
}

/** What a resolved site holds of the setting: `collections: true`, or nothing. */
export function collectionsSettingOf(site: { collections?: unknown }): { collections?: true } {
  return site.collections ? { collections: true } : {};
}
