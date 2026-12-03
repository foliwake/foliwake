// The purge tags of a route, and the `Cache-Tag` header a response carries. Every tag starts with
// `fw:<site>:`, so a CDN zone shared with another system holds no Foliwake tag that system could also
// send, and purging one never evicts the other's responses. The header carries the tags the purgers
// send (mutableTag, pathTag: src/cdn/cloudflare.ts), so a tag-purging CDN in front of the delivery
// service is purged as the Worker's own cache is, and one more tag naming the page or index.
import { mutableTag, pathTag } from './response-cache.js';
import { plainPagePath } from './route-access.js';

/** The purge tags of a route: a page and its plain URL share one; /index.plain.html can be either page. */
export function routeTags(site: string, pathname: string): string[] {
  const plainPage = plainPagePath(pathname);
  const paths = plainPage === '/index' ? ['/', '/index'] : [plainPage ?? pathname];
  return [mutableTag(site), ...paths.map((path) => pathTag(site, path))];
}

/** The tag naming one page, by its ID. */
export function pageTag(site: string, pageId: string): string {
  return `fw:${encodeURIComponent(site)}:page:${encodeURIComponent(pageId)}`;
}

/** The tag naming one index or sitemap, by its target. */
export function indexTag(site: string, target: string): string {
  return `fw:${encodeURIComponent(site)}:index:${target}`;
}

/** The `Cache-Tag` header of a response on `pathname`, with the tags that name what it holds. */
export function cacheTagHeader(site: string, pathname: string, ...named: string[]): { 'Cache-Tag': string } {
  return { 'Cache-Tag': [...routeTags(site, pathname), ...named].join(',') };
}
