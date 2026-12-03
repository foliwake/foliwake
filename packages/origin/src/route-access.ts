// Which routes anyone may read, for one release: shared by the origin and the read broker, so that
// both give the same answer. An index is open only if its target and every page it lists are open,
// because its rows copy page titles and descriptions. The sitemap lists pages without an index to check
// here, so it stays closed, at whatever `.xml` path a release serves it.
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import { type AccessConfig, isOpenPath, parseAccessConfig } from '@foliwake/release-formats/access';
import { isSitemapShaped } from '@foliwake/release-formats/query';

export { isSitemapShaped, sitemapTargetOf } from '@foliwake/release-formats/query';

// Plain and Markdown URLs map only page paths of this shape.
export const PAGE_PATH = /^(?:\/[a-z0-9]+(?:[-_][a-z0-9]+)*)+$/;

/** The page path a `<page path>.plain.html` URL names; `/index.plain.html` gives `/index`. Null otherwise. */
export function plainPagePath(pathname: string): string | null {
  if (!pathname.endsWith('.plain.html')) return null;
  const base = pathname.slice(0, -'.plain.html'.length);
  return PAGE_PATH.test(base) ? base : null;
}

/** The rules in an access file, if the file is the one its code release lists and is valid. */
export function checkAccessFile(
  body: Buffer,
  digest: string,
): { config: AccessConfig; problem?: undefined } | { config?: undefined; problem: string } {
  if (digestBytes(body) !== digest) return { problem: 'failed its digest check' };
  const { config } = parseAccessConfig(body);
  return config ? { config } : { problem: 'is invalid' };
}

export interface RouteFacts {
  config: AccessConfig | null;
  /** Whether the route is a query index of this kind of path, and its digest when this release has it. */
  index: { digest: string | null } | null;
  entries(): Promise<Readonly<Record<string, unknown>>>;
  /** The rows of an index, or null when they cannot be read: such an index is not open. */
  indexRows(digest: string): Promise<readonly (readonly string[])[] | null>;
}

export async function routeIsOpen(
  pathname: string,
  { config, index, entries, indexRows }: RouteFacts,
): Promise<boolean> {
  if (isSitemapShaped(pathname)) return false; // any sitemap target (`sitemap.target`), whatever the release
  if (index) {
    if (!isOpenPath(config, pathname)) return false;
    if (index.digest === null) return true; // answers 404
    const rows = await indexRows(index.digest);
    return rows !== null && rows.every((row) => isOpenPath(config, row[0]));
  }
  const plain = plainPagePath(pathname);
  if (plain === null) return isOpenPath(config, pathname);
  if (plain === '/index') {
    // /index.plain.html names the root page when no /index page exists. When both exist it answers
    // 409, which reveals both, so it is open only if both are.
    const pages = await entries();
    if (Object.hasOwn(pages, '/')) {
      if (!Object.hasOwn(pages, '/index')) return isOpenPath(config, '/');
      return isOpenPath(config, '/') && isOpenPath(config, '/index');
    }
  }
  return isOpenPath(config, plain);
}
