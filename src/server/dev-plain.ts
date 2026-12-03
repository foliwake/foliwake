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
