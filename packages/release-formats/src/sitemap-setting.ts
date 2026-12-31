// The `sitemap` line of `site.yaml`: where the site's sitemap is served, and the addresses its files have.
//
//   sitemap: true                          # at /sitemap.xml
//   sitemap: { target: /news/sitemap.xml }
//
// The target is an index of numbered parts beside it: /sitemap.xml, /sitemap-1.xml, /sitemap-2.xml. The parser accepts
// the line, and no address serves that sitemap yet: a code release that has it is refused when it is prepared
// (SITEMAP_UNAVAILABLE). The `sitemap` of `query.yaml` is another setting (query.ts).
import { unprefixedAssetPath } from './delivery-paths.js';
import { sitemapTargetProblem } from './query.js';

/** The parts one index may name (sitemaps.org). */
export const SITEMAP_PARTS_LIMIT = 50_000;

export interface SitemapSetting {
  target: string;
}

/** Why a valid `sitemap` line still refuses the site code. */
export const SITEMAP_UNAVAILABLE =
  'sitemap: not available yet, no address would serve it; remove the line. ' +
  'The `sitemap` of query.yaml works as before.';

/** The address of part `number`, from 1: `/news/sitemap.xml` has the first part `/news/sitemap-1.xml`. */
export function sitemapPartPath(target: string, number: number): string {
  if (!Number.isInteger(number) || number < 1 || number > SITEMAP_PARTS_LIMIT) {
    throw new RangeError(`A sitemap has parts 1 to ${SITEMAP_PARTS_LIMIT}, not ${number}`);
  }
  return `${target.slice(0, -'.xml'.length)}-${number}.xml`;
}

/**
 * Why `target` cannot be the `sitemap` target of site.yaml (null: it can). Its longest part must be an address that is
 * served too, so every part of a target that passes is one.
 */
export function sitemapSettingTargetProblem(target: string): string | null {
  const problem = sitemapTargetProblem(target);
  if (problem !== null) return problem;
  // Delivery takes such a path for a code or media file under an asset prefix, the parts beside it too.
  if (unprefixedAssetPath(target) !== target) return 'is where code and media files are served under an asset prefix';
  const lastPart = sitemapPartPath(target, SITEMAP_PARTS_LIMIT);
  const partProblem = sitemapTargetProblem(lastPart);
  return partProblem === null ? null : `is too long: its part ${JSON.stringify(lastPart)} ${partProblem}`;
}
