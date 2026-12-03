// Hash routes of the workspace.
//
//   #/sites/<id>/overview                  Overview (default): live, preview, code and running work at a glance
//   #/sites/<id>/pages[/<pageId>]          Pages: review and publish; a page ID opens its drawer
//   #/sites/<id>/sources[/<sourceId>]      Sources; a source ID focuses that source
//   #/sites/<id>/frontend                  Frontend
//   #/sites/<id>/activity                  Activity: the site's operations in this admin process
//   #/sites/<id>/history[/<siteRelease>]   History; a release selects that version
//   #/sites/<id>/settings[/<tab>]          Settings: addresses | storage | delivery | media
//   #/setup                                Add site (owned by the setup work; placeholder here)
//   #/installation/sites                   Installation › Sites
//   #/org[/<org>]/members                  Organisation › Members
//   #/account/computers                    Account › Signed-in computers
//
// An incomplete hash is replaced by its canonical one (history.replaceState), so Back never loops.
export const SECTIONS = {
  overview: 'Overview',
  pages: 'Pages',
  sources: 'Sources',
  frontend: 'Frontend',
  activity: 'Activity',
  history: 'History',
  settings: 'Settings',
} as const;
export type Section = keyof typeof SECTIONS;

export const SETTINGS_TABS = {
  addresses: 'Addresses & access',
  storage: 'Storage',
  delivery: 'Delivery & cache',
  media: 'Media',
} as const;
export type SettingsTab = keyof typeof SETTINGS_TABS;

export type Route =
  | { kind: 'none' }
  | { kind: 'setup'; draftId: string | null }
  | { kind: 'site'; siteId: string; section: Section; sub: string | null }
  | { kind: 'org'; org: string | null }
  | { kind: 'account' }
  | { kind: 'installation-sites' };

const enc = encodeURIComponent;

export function siteHash(siteId: string, section: Section = 'pages', sub: string | null = null): string {
  return `#/sites/${enc(siteId)}/${section}${sub ? `/${enc(sub)}` : ''}`;
}

export const orgHash = (org: string | null = null) => (org ? `#/org/${enc(org)}/members` : '#/org/members');
export const ACCOUNT_HASH = '#/account/computers';
export const INSTALLATION_SITES_HASH = '#/installation/sites';

export const setupHash = (draftId: string | null = null) => (draftId ? `#/setup/${enc(draftId)}` : '#/setup');

/**
 * Parses a hash. `canonical` is set when the address bar should be replaced
 * (an incomplete hash); the route is already the canonical one.
 */
export function parseRoute(hash: string): { route: Route; canonical: string | null } {
  const raw = hash.replace(/^#\/?/, '');
  let parts: string[];
  try {
    parts = raw.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return { route: { kind: 'none' }, canonical: null };
  }
  if (parts[0] === 'org') return parts[1] && parts[1] !== 'members' ? { route: { kind: 'org', org: parts[1] }, canonical: null } : { route: { kind: 'org', org: null }, canonical: null };
  if (parts[0] === 'account') return { route: { kind: 'account' }, canonical: null };
  if (parts[0] === 'installation' && parts[1] === 'sites') return { route: { kind: 'installation-sites' }, canonical: null };
  if (parts[0] === 'setup') return { route: { kind: 'setup', draftId: parts[1] ?? null }, canonical: null };
  if (parts[0] === 'sites' && parts[1]) {
    const siteId = parts[1];
    const screen = parts[2];
    let section: Section;
    let sub: string | null = parts[3] ?? null;
    if (screen && Object.hasOwn(SECTIONS, screen)) {
      section = screen as Section;
    } else {
      // A site without a (known) destination opens on its Overview.
      section = 'overview';
      sub = null;
    }
    if (section === 'settings' && sub !== null && !Object.hasOwn(SETTINGS_TABS, sub)) sub = null;
    if (section === 'frontend' || section === 'overview' || section === 'activity') sub = null;
    const route: Route = { kind: 'site', siteId, section, sub };
    const canonical = siteHash(siteId, section, sub);
    return { route, canonical: canonical === `#/${raw}` || canonical === hash ? null : canonical };
  }
  return { route: { kind: 'none' }, canonical: null };
}
