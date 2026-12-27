// The HTML of a working page in `foliwake dev`: the local shell (html.ts) with what the site code gives the page.
import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import { shellStylesheets } from '@foliwake/release-formats/descriptor';
import {
  type ChromeHtml,
  isFragmentPage,
  pageChromePaths,
  readPageChrome,
} from '@foliwake/release-formats/site-chrome';
import { pageTemplate } from '@foliwake/release-formats/templates';

import type { SiteResult } from '../content/index.js';
import type { PageResult } from '../content/page.js';
import type { SiteCode } from '../content/site-code.js';
import { renderDiagnosticsPage, renderPageShell } from './html.js';

/**
 * The chrome of a working page: the bodies of the working pages site.yaml `chrome` (or the page's own
 * `header` / `footer` field) names, as preview composes them from its release. A fragment page that does not
 * compile has no landmark, as a fragment missing from a release has none.
 */
async function localChrome(page: PageResult, siteCode: SiteCode | null, pages: readonly PageResult[]) {
  if (!siteCode?.chrome) return null;
  // A fragment page is shown alone, so that it can be edited; preview and live answer 404 for it.
  const entries = Object.fromEntries(pages.map((other) => [other.path ?? '', { metadata: { fields: other.fields } }]));
  if (page.path !== null && isFragmentPage(siteCode.chrome, entries, page.path)) return null;
  const paths = pageChromePaths(siteCode.chrome, page.fields);
  const find = (path: string) => pages.find((other) => other.path === path && other.body != null) ?? null;
  return readPageChrome(paths, find, (fragment) => String(fragment.body));
}

/**
 * The local shell of a compiled page, with what the site code gives it: the stylesheets of its blocks, its
 * template, the page fields site.yaml names in <head>, its head settings and the site's header and footer from
 * `pages`.
 */
export async function localPageHtml(
  page: PageResult,
  lang: string,
  siteCode: SiteCode | null,
  descriptor: unknown,
  pages: readonly PageResult[] = [],
): Promise<string> {
  const componentCss = page.components.length > 0 ? shellStylesheets(page.components, descriptor) : [];
  const template = pageTemplate(page.template, siteCode?.templates);
  const htmlContract = HTML_CONTRACT;
  const headFields = siteCode?.headFields;
  const chrome: ChromeHtml | null = await localChrome(page, siteCode, pages);
  const head = siteCode?.head ?? null;
  const shell = { page, lang: page.lang ?? lang, htmlContract, componentCss, template, headFields, chrome, head };
  return renderPageShell(shell);
}

/** The list of all problems of the working site. */
export function diagnosticsHtml({ pages, diagnostics }: SiteResult): string {
  const errors = diagnostics.filter(({ severity }) => severity === 'error').length;
  return renderDiagnosticsPage({
    title: 'Content diagnostics',
    intro: `${pages.length} page(s), ${diagnostics.length} diagnostic(s), ${errors} error(s).`,
    diagnostics,
  });
}

/** What a page that cannot be rendered shows in its place: its problems. */
export function failedPageHtml(rawPath: string, failing: readonly PageResult[]): string {
  const diagnostics = failing.flatMap((page) => page.diagnostics);
  const errors = diagnostics.filter(({ severity }) => severity === 'error').length;
  return renderDiagnosticsPage({
    title: `Cannot render ${rawPath}`,
    intro: `The page source has ${errors} error(s).`,
    diagnostics,
  });
}
