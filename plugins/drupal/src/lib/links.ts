// Links in an article body: links to published articles of this source (by entity UUID, /node/<id>,
// URL alias or an absolute address on the Drupal site) and to the article list become page paths;
// external http(s), mailto and tel links are kept; everything else is refused with a reason.
import type { LinkRequest, LinkTarget } from './convert-temporary.js';
import { pathOf } from './identity.js';
import type { Member } from './members.js';
import type { ScanState } from './scan-state.js';
import type { Language } from './settings.js';
import { listPathOf, type Site } from './site.js';

/** A path on the Drupal site (below the base address) with its #fragment, or the target already decided. */
type Internal = { internal: string } | { target: LinkTarget };

const unresolved = (message: string) => ({ ok: false, code: 'DRUPAL_LINK_UNRESOLVED', message }) as const;
const unsupported = (message: string): LinkTarget => ({ ok: false, code: 'DRUPAL_LINK_UNSUPPORTED', message });
const shownHref = (href: string): string => JSON.stringify(href.slice(0, 80));
const RELATIVE_LINK = "is not supported; link to the article itself (Drupal's link dialog) or use an absolute address";

const membersIn = (scan: ScanState, l: Language): Member[] => scan.members.get(l.langcode) ?? [];

/** A link Drupal's editor wrote by entity (data-entity-type="node" + UUID). */
function entityLink(site: Site, uuid: string, lang: Language, scan: ScanState): LinkTarget {
  const target = membersIn(scan, lang).find((m) => m.uuid === uuid);
  if (!target) {
    return unresolved(
      `the link to node ${uuid} points to content that is not a published ${lang.langcode} article of this source`,
    );
  }
  const path = pathOf(site, target);
  if (path.ok) return { ok: true, url: path.path };
  return unresolved(`the link to node ${uuid} points to an article without a valid page path`);
}

/** An absolute http(s) link: kept when it leaves the Drupal site, else its path below the base address. */
function absoluteLink(site: Site, href: string): Internal {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { target: unsupported(`the link ${shownHref(href)} is not a valid URL`) };
  }
  const basePath = new URL(site.settings.baseUrl).pathname.replace(/\/+$/, '');
  const onSite = url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
  if (url.origin !== site.origin || !onSite) return { target: { ok: true, url: href } };
  if (url.search !== '') {
    return {
      target: unresolved(
        `the link to ${url.pathname} on the Drupal site has a query string, which has no page equivalent`,
      ),
    };
  }
  return { internal: (url.pathname.slice(basePath.length) || '/') + url.hash };
}

/** Sorts a link that is not an entity link: kept, refused, or a path on the Drupal site. */
function classify(site: Site, href: string): Internal {
  if (href.startsWith('#')) return { target: { ok: true, url: href } };
  if (/^\/\//.test(href)) {
    return { target: unsupported(`the protocol-relative link ${shownHref(href)} is not supported; write https://…`) };
  }
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href)?.[1]?.toLowerCase();
  if (scheme !== undefined) {
    if (scheme === 'mailto' || scheme === 'tel') return { target: { ok: true, url: href } };
    if (scheme !== 'http' && scheme !== 'https') {
      return { target: unsupported(`links with the ${scheme}: scheme are not supported`) };
    }
    return absoluteLink(site, href);
  }
  if (href.startsWith('/')) return { internal: href };
  return { target: unsupported(`the relative link ${shownHref(href)} ${RELATIVE_LINK}`) };
}

/** The member a site path (without language prefix) names: /node/<id> or its URL alias. */
function memberAt(members: Member[], rest: string): Member | undefined {
  const node = /^\/node\/(\d{1,10})$/.exec(rest);
  if (node) return members.find((m) => m.nid === Number(node[1]));
  return members.find((m) => (m.alias ?? `/node/${m.nid}`) === rest);
}

/** A path on the Drupal site: the front page, the article list or a published article of this source. */
function internalLink(site: Site, internal: string, scan: ScanState): LinkTarget {
  const { settings } = site;
  const hashAt = internal.indexOf('#');
  const fragment = hashAt >= 0 ? internal.slice(hashAt) : '';
  let pathname = hashAt >= 0 ? internal.slice(0, hashAt) : internal;
  if (pathname.includes('?')) {
    return unresolved(`the link to ${pathname.split('?')[0]} has a query string, which has no page equivalent`);
  }
  try {
    pathname = decodeURI(pathname);
  } catch {
    return unresolved('a link has an invalid percent-encoding');
  }
  pathname = pathname.replace(/\/+$/, '') || '/';
  const first = pathname.split('/')[1] ?? '';
  const prefixed = settings.languages.find((l) => l.drupalPrefix !== '' && l.drupalPrefix === first);
  const target =
    prefixed ?? settings.languages.find((l) => l.drupalPrefix === '') ?? (settings.languages[0] as Language);
  const rest = prefixed ? pathname.slice(first.length + 1) || '/' : pathname;
  if (rest === '/') return { ok: true, url: (target.pathPrefix ? `/${target.pathPrefix}` : '/') + fragment };
  if (rest === settings.listPath) {
    if (!settings.list) {
      return unresolved(`the link to ${pathname} points to the article list, which this source does not generate`);
    }
    return { ok: true, url: listPathOf(site, target) + fragment };
  }
  const found = memberAt(membersIn(scan, target), rest);
  if (!found) {
    return unresolved(
      `the link to ${pathname} points to Drupal content that is not a published ${target.langcode} article ` +
        'of this source (only articles and the article list can be linked)',
    );
  }
  const path = pathOf(site, found);
  if (path.ok) return { ok: true, url: path.path + fragment };
  return unresolved(`the link to ${pathname} points to an article without a valid page path`);
}

/**
 * Rewrites a body link: internal Drupal links to page paths, external
 * links kept, everything else refused. `lang`: the article's language.
 */
export function resolveLink(site: Site, request: LinkRequest, lang: Language, scan: ScanState): LinkTarget {
  if (request.entityType === 'node' && request.entityUuid) return entityLink(site, request.entityUuid, lang, scan);
  const sorted = classify(site, request.href);
  if ('target' in sorted) return sorted.target;
  return internalLink(site, sorted.internal, scan);
}
