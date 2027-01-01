// Hash routes of the workspace.
//
//   #/sites/<id>/pages[/<pageId>]          Pages (default): review and publish; a page ID opens its drawer
//   #/sites/<id>/pages?graph=<pageId>,…   The storage graph of up to 5 pages (graph-route.ts)
//   #/sites/<id>/redirects                 Redirects: old addresses, the check of their table, the rows
//   #/sites/<id>/media[/<itemId>]          Media: the site's pictures; an item ID opens its drawer
//   #/sites/<id>/media[/…]?pages=none…    The files that stand on no page (no-page-route.ts)
//   #/sites/<id>/sources[/<sourceId>]      Sources; a source ID focuses that source
//   #/sites/<id>/code                      Code: the site's frontend code and its releases
//   #/sites/<id>/history[/<siteRelease>]   History › Versions; a release selects that version
//   #/sites/<id>/history/activity          History › Activity: the site's operations
//   #/sites/<id>/settings[/<tab>]          Settings: addresses (default) | token | storage | delivery | images
//   #/setup                                Add site
//   #/installation/sites                   Installation › Sites
//   #/org[/<org>]/members                  Installation › Members
//   #/account/computers                    Account › Signed-in computers
//
// Older addresses stay valid: overview opens Pages, frontend opens Code, activity opens History › Activity,
// settings/media opens Settings › Images.
// An incomplete or older hash is replaced by its canonical one (history.replaceState), so Back never loops.
import { type GraphRoute, graphQuery, parseGraphQuery } from './graph-route';
import { type NoPageRoute, noPageQuery, parseNoPageQuery } from './no-page-route';

export const SECTIONS = {
  pages: 'Pages',
  redirects: 'Redirects',
  media: 'Media',
  sources: 'Sources',
  code: 'Code',
  history: 'History',
  settings: 'Settings',
} as const;
export type Section = keyof typeof SECTIONS;

/** The History tab of a site's operations; any other History sub-path is a release. */
export const ACTIVITY_TAB = 'activity';

/** Retired destinations and where they went: [section, sub]. */
const ALIASES: Record<string, [Section, string | null]> = {
  overview: ['pages', null],
  frontend: ['code', null],
  activity: ['history', ACTIVITY_TAB],
};

/** Settings tabs that got another name. */
const SETTINGS_ALIASES: Record<string, SettingsTab> = { media: 'images' };

/** Destinations that take no sub-path. */
const WITHOUT_SUB: readonly Section[] = ['code', 'redirects'];

export const SETTINGS_TABS = {
  addresses: 'Addresses',
  token: 'Preview token',
  storage: 'Storage',
  delivery: 'Delivery & cache',
  images: 'Images',
} as const;
export type SettingsTab = keyof typeof SETTINGS_TABS;

export type Route =
  | { kind: 'none' }
  | { kind: 'setup'; draftId: string | null }
  | { kind: 'site'; siteId: string; section: Section; sub: string | null; graph?: GraphRoute; noPage?: NoPageRoute }
  | { kind: 'org'; org: string | null }
  | { kind: 'account' }
  | { kind: 'installation-sites' };

const enc = encodeURIComponent;

export function siteHash(siteId: string, section: Section = 'pages', sub: string | null = null): string {
  return `#/sites/${enc(siteId)}/${section}${sub ? `/${enc(sub)}` : ''}`;
}

/** The storage graph of some pages, opened from Pages. */
export const graphHash = (siteId: string, graph: GraphRoute): string => `${siteHash(siteId)}?${graphQuery(graph)}`;

/** Media, or one item of it; `noPage`: with the list of the files that stand on no page. */
export function mediaHash(siteId: string, item: string | null, noPage: NoPageRoute | null): string {
  const hash = siteHash(siteId, 'media', item);
  return noPage === null ? hash : `${hash}?${noPageQuery(noPage)}`;
}

export const orgHash = (org: string | null = null) => (org ? `#/org/${enc(org)}/members` : '#/org/members');
export const ACCOUNT_HASH = '#/account/computers';
export const INSTALLATION_SITES_HASH = '#/installation/sites';

export const setupHash = (draftId: string | null = null) => (draftId ? `#/setup/${enc(draftId)}` : '#/setup');

/** The tab a settings address names now; null (the first tab) for an unknown one. */
function settingsTab(sub: string): SettingsTab | null {
  if (Object.hasOwn(SETTINGS_ALIASES, sub)) return SETTINGS_ALIASES[sub]!;
  return Object.hasOwn(SETTINGS_TABS, sub) ? (sub as SettingsTab) : null;
}

/** The section and sub-path a site's screen segment names; an unknown or missing one opens Pages. */
function siteDestination(screen: string | undefined, sub: string | null): [Section, string | null] {
  if (screen && Object.hasOwn(ALIASES, screen)) return ALIASES[screen]!;
  if (!screen || !Object.hasOwn(SECTIONS, screen)) return ['pages', null];
  const section = screen as Section;
  if (WITHOUT_SUB.includes(section)) return [section, null];
  if (section === 'settings' && sub !== null) return [section, settingsTab(sub)];
  return [section, sub];
}

function siteRoute(raw: string, hash: string, parts: string[]): { route: Route; canonical: string | null } {
  const siteId = parts[1]!;
  const [section, sub] = siteDestination(parts[2], parts[3] ?? null);
  const query = raw.split('?')[1] ?? '';
  const graph = section === 'pages' && sub === null ? parseGraphQuery(query) : null;
  const noPage = section === 'media' ? parseNoPageQuery(query) : null;
  const asked = { ...(graph === null ? {} : { graph }), ...(noPage === null ? {} : { noPage }) };
  const route: Route = { kind: 'site', siteId, section, sub, ...asked };
  const plain = noPage === null ? siteHash(siteId, section, sub) : mediaHash(siteId, sub, noPage);
  const canonical = graph === null ? plain : graphHash(siteId, graph);
  return { route, canonical: canonical === `#/${raw}` || canonical === hash ? null : canonical };
}

function hashParts(raw: string): string[] | null {
  try {
    return raw.split('?')[0]!.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
}

/**
 * Parses a hash. `canonical` is set when the address bar should be replaced
 * (an incomplete or older hash); the route is already the canonical one.
 */
export function parseRoute(hash: string): { route: Route; canonical: string | null } {
  const raw = hash.replace(/^#\/?/, '');
  const parts = hashParts(raw);
  const plain = (route: Route) => ({ route, canonical: null });
  if (!parts) return plain({ kind: 'none' });
  if (parts[0] === 'org') return plain({ kind: 'org', org: parts[1] && parts[1] !== 'members' ? parts[1] : null });
  if (parts[0] === 'account') return plain({ kind: 'account' });
  if (parts[0] === 'installation' && parts[1] === 'sites') return plain({ kind: 'installation-sites' });
  if (parts[0] === 'setup') return plain({ kind: 'setup', draftId: parts[1] ?? null });
  if (parts[0] === 'sites' && parts[1]) return siteRoute(raw, hash, parts);
  return plain({ kind: 'none' });
}
