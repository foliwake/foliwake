import type { SiteResult } from '../content/index.js';

// `foliwake dev` serves `<page path>.plain.html` as preview and live do (packages/origin/src/plain-pages.ts):
// the page's body without the shell. `/index.plain.html` names the root page unless a real `/index` page exists;
// with both, neither is chosen (409, as the origin answers).
const PAGE_PATH = /^(?:\/[a-z0-9]+(?:[-_][a-z0-9]+)*)+$/;
const SUFFIX = '.plain.html';

/** The page path a `<page path>.plain.html` URL names (before the `/index` rule); null for any other URL. */
export function devPlainPath(rawPath: string): string | null {
  if (!rawPath.endsWith(SUFFIX)) return null;
  const base = rawPath.slice(0, -SUFFIX.length);
  return PAGE_PATH.test(base) ? base : null;
}

/** The page a plain URL serves: `/index` names `/` unless an `/index` page exists; null when both exist. */
export function plainPageOf(paths: ReadonlySet<string>, pagePath: string): string | null {
  if (pagePath !== '/index') return pagePath;
  if (paths.has('/') && paths.has('/index')) return null;
  return paths.has('/index') ? pagePath : '/';
}

export function plainResponse(site: SiteResult, plainPath: string) {
  const paths = new Set(site.pages.flatMap((page) => (page.path === null ? [] : [page.path])));
  const pagePath = plainPageOf(paths, plainPath);
  if (pagePath === null) {
    const body = 'Both / and /index are pages; /index.plain.html names neither.\n';
    const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
    return { status: 409, headers, body };
  }
  const page = site.pages.find((candidate) => candidate.path === pagePath && candidate.body != null);
  if (!page) return null;
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  return { status: 200, headers, body: String(page.body) };
}
