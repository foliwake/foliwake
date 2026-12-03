// Folders of a site's pages:
// only a grouping of URL paths for the dashboard's Folder filter. The engine
// has no folder entity and no folder rule. Shared by the dashboard (bundled)
// and the tests; no Node imports here.

/** `/lessons/` → `/lessons`; `/` stays `/`; null for something that is not a page path. */
export function normalizeFolder(folder: string): string | null {
  if (!folder.startsWith('/')) return null;
  const trimmed = folder.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/**
 * Whether `pagePath` is in `folder`, by whole URL segments: `/lessons` holds
 * `/lessons`, `/lessons/` and `/lessons/…`, never `/lessons-old`. The root `/`
 * holds every page.
 */
export function inFolder(pagePath: string, folder: string): boolean {
  const base = normalizeFolder(folder);
  if (base === null || !pagePath.startsWith('/')) return false;
  if (base === '/') return true;
  return pagePath === base || pagePath.startsWith(`${base}/`);
}

/** Every folder above the given page paths (`/a/b/c` → `/a`, `/a/b`), sorted; the root is not listed. */
export function foldersOf(pagePaths: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const pagePath of pagePaths) {
    const segments = pagePath.split('/').filter(Boolean);
    for (let i = 1; i < segments.length; i += 1) out.add(`/${segments.slice(0, i).join('/')}`);
  }
  return [...out].sort();
}
