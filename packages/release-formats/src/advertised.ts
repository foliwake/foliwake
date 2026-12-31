// Which pages of a release may be advertised: named to a stranger by the site itself, in its sitemap or as the
// counterpart of another page. One rule, so that every place that advertises pages gives the same answer. Nothing
// uses it yet. It knows the release only: a restriction of the delivery (an emergency deny) comes on top of it, and
// no token ever makes it wider.
import { digestBytes } from '@foliwake/versioned-repository/canonical';

import { ACCESS_FILE, type AccessConfig, isOpenPath, parseAccessConfig } from './access.js';
import { globMatches } from './query.js';

/**
 * The access rules of a code release. `none` only when its record lists no access.yaml; a listed file that cannot be
 * used is `unreadable`, which closes everything.
 */
export type AccessRules =
  { state: 'none' } | { state: 'rules'; config: AccessConfig } | { state: 'unreadable'; problem: string };

const unreadable = (problem: string): AccessRules => ({
  state: 'unreadable',
  problem: `${ACCESS_FILE} ${problem}`,
});

/**
 * The rules from the digest the code release lists for access.yaml (null: it lists none) and the stored bytes (null:
 * the store does not have them). A store that could not answer is an error of the caller's read, never null.
 */
export function accessRulesOf(listedDigest: string | null, bytes: Uint8Array | null): AccessRules {
  if (listedDigest === null) return { state: 'none' };
  if (bytes === null) return unreadable('is listed by the code release and missing');
  if (digestBytes(bytes) !== listedDigest) return unreadable('does not match its digest');
  const { config, problems } = parseAccessConfig(bytes);
  return config ? { state: 'rules', config } : unreadable(`is invalid: ${problems.join('; ')}`);
}

export interface Visibility {
  access: AccessRules;
  /** Whether the delivery closes ordinary pages when the code has no access.yaml (a Worker does). */
  closedWithoutRules: boolean;
}

/** Whether anybody may read the page at `path`, without a token. */
export function isOpenToAnybody(path: string, { access, closedWithoutRules }: Visibility): boolean {
  switch (access.state) {
    case 'none':
      return !closedWithoutRules;
    case 'rules':
      return isOpenPath(access.config, path);
    case 'unreadable':
      return false;
  }
}

/** The page field that keeps a page out of search engines. */
export const ROBOTS_FIELD = 'robots';
const KEEPS_OUT = ['noindex', 'none'];

type PageFields = Readonly<Record<string, string | readonly string[]>>;

/** Whether the page asks not to be indexed: `robots: noindex`, also among other values or in capitals. */
export function isNoindex(fields: PageFields | undefined): boolean {
  if (fields === undefined || !Object.hasOwn(fields, ROBOTS_FIELD)) return false;
  const values = [fields[ROBOTS_FIELD]].flat();
  const words = values.flatMap((value) => value.toLowerCase().split(/[\s,]+/));
  return words.some((word) => KEEPS_OUT.includes(word));
}

/** A release as the rule sees it; `fragments`: its header and footer pages (site-chrome.ts fragmentPaths). */
export interface AdvertisedRelease extends Visibility {
  fragments: ReadonlySet<string>;
}

/** Whether the page at `path` may be advertised: a page of its own, open to anybody, and not `noindex`. */
export function isAdvertised(path: string, fields: PageFields | undefined, release: AdvertisedRelease): boolean {
  if (release.fragments.has(path) || isNoindex(fields)) return false;
  return isOpenToAnybody(path, release);
}

/**
 * Why the sitemap served at `routes` (its index and every part) is closed as a whole; null: it is open. The `sitemap`
 * line of site.yaml opens these addresses, so no `allow` has to name them; a `deny` that matches one closes them all.
 */
export function sitemapClosedProblem(
  routes: readonly string[],
  { access, closedWithoutRules }: Visibility,
): string | null {
  if (access.state === 'unreadable') return access.problem;
  if (access.state === 'none') {
    return closedWithoutRules ? `the site code has no ${ACCESS_FILE}, and its delivery closes every page then` : null;
  }
  const { deny } = access.config;
  const denied = routes.find((route) => deny.some((glob) => globMatches(glob, route)));
  return denied === undefined ? null : `a deny of ${ACCESS_FILE} matches ${denied}`;
}
