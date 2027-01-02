// The <head> tags of the site head settings (site-head.ts): icons and theme colour from the shell, and the
// social preview (Open Graph, Twitter card) of one page. Shared by composeReleasePage and the local dev
// shell. Tags that need an absolute URL (og:url, og:image) are written only with the page's public address,
// which live has when the site has a `liveUrl`; preview, review and `foliwake dev` leave them out.
import { escapeHtml } from './html.js';
import type { SiteHead, ThemeColors } from './site-head.js';

/** What of a page its social preview names. `image`: the page's own image URL (entry `metadata.image`). */
export interface SocialPage {
  title: string | null;
  description: string | null;
  image?: string | undefined;
}

/** Where the page is: its code base, its asset prefix ('' for none) and its public address (null: none). */
export interface PagePlace {
  codeBase: string;
  assetPrefix: string;
  canonicalUrl: string | null;
}

const ICON_TYPES: Readonly<Record<string, string>> = { '.svg': 'image/svg+xml', '.png': 'image/png' };

function iconType(file: string): string {
  return ICON_TYPES[file.slice(file.lastIndexOf('.'))] ?? '';
}

const meta = (attribute: string, name: string, content: string, extra = ''): string =>
  `<meta ${attribute}="${escapeHtml(name)}" content="${escapeHtml(content)}"${extra}>`;

function themeColorTags(color: string | ThemeColors | undefined): string[] {
  if (color === undefined) return [];
  if (typeof color === 'string') return [meta('name', 'theme-color', color)];
  const schemes = (['light', 'dark'] as const).filter((scheme) => color[scheme] !== undefined);
  return schemes.map((scheme) =>
    meta('name', 'theme-color', color[scheme] as string, ` media="(prefers-color-scheme: ${scheme})"`),
  );
}

/** The icon links and theme colour of a site whose shell has `head`; none without it. */
export function siteHeadTags(head: SiteHead | null | undefined, codeBase: string): string[] {
  if (!head) return [];
  const icon =
    head.icon === undefined
      ? []
      : [`<link rel="icon" href="${escapeHtml(codeBase + head.icon)}" type="${iconType(head.icon)}">`];
  const touch =
    head.appleTouchIcon === undefined
      ? []
      : [`<link rel="apple-touch-icon" href="${escapeHtml(codeBase + head.appleTouchIcon)}">`];
  return [...icon, ...touch, ...themeColorTags(head.themeColor)];
}

/** Whether a page gets a social preview: its site names a site name or image, or the page has an image. */
export function hasSocialPreview(head: SiteHead | null | undefined, page: SocialPage): boolean {
  return head?.siteName !== undefined || head?.image !== undefined || page.image !== undefined;
}

/** No social network shows an SVG: a page with one has the picture of the site there, like a page without any. */
const isShownInPreviews = (image: string | undefined): image is string => image !== undefined && !/\.svg$/.test(image);

// The absolute URL of the page's image (a CDN URL is one already), else of the site's; null without either.
function imageUrl(head: SiteHead | null | undefined, page: SocialPage, place: PagePlace, address: string) {
  if (isShownInPreviews(page.image)) {
    const isAbsolute = /^https?:/.test(page.image);
    return new URL(isAbsolute ? page.image : place.assetPrefix + page.image, address).href;
  }
  return head?.image === undefined ? null : new URL(place.codeBase + head.image, address).href;
}

function addressTags(head: SiteHead | null | undefined, page: SocialPage, place: PagePlace): string[] {
  if (place.canonicalUrl === null) return [meta('name', 'twitter:card', 'summary')];
  const image = imageUrl(head, page, place, place.canonicalUrl);
  const card = image === null ? 'summary' : 'summary_large_image';
  const imageTags = image === null ? [] : [meta('property', 'og:image', image)];
  return [meta('property', 'og:url', place.canonicalUrl), ...imageTags, meta('name', 'twitter:card', card)];
}

/**
 * The Open Graph and Twitter card tags of one page (hasSocialPreview): type, site name, title and
 * description always; og:url and og:image only with the page's public address.
 */
export function socialTags(head: SiteHead | null | undefined, page: SocialPage, place: PagePlace): string[] {
  if (!hasSocialPreview(head, page)) return [];
  const site = head?.siteName === undefined ? [] : [meta('property', 'og:site_name', head.siteName)];
  const title = page.title === null ? [] : [meta('property', 'og:title', page.title)];
  const description = page.description === null ? [] : [meta('property', 'og:description', page.description)];
  const own = [meta('property', 'og:type', 'website'), ...site, ...title, ...description];
  return [...own, ...addressTags(head, page, place)];
}
