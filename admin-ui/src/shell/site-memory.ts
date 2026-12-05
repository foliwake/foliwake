// The site the workspace last showed. The site switcher keeps naming it on installation pages, the rail links
// to its screens there, and the workspace opens on it. A per-browser convenience in localStorage; where
// storage is unavailable it lasts for this page.
const KEY = 'foliwake-admin-last-site';
let memory: string | null = null;

export function readLastSite(): string | null {
  try {
    return window.localStorage.getItem(KEY) ?? memory;
  } catch {
    return memory;
  }
}

export function rememberSite(siteId: string) {
  memory = siteId;
  try {
    window.localStorage.setItem(KEY, siteId);
  } catch {
    /* storage unavailable: kept in memory for this page */
  }
}

/**
 * The site to name when no site is selected: the remembered one while it still exists, else the first.
 * Null only when there are no sites.
 */
export function fallbackSite(siteIds: readonly string[], remembered: string | null): string | null {
  if (remembered && siteIds.includes(remembered)) return remembered;
  return siteIds[0] ?? null;
}
