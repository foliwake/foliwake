// The HTML of a working page in `foliwake dev`: the local shell (html.ts) with what the site code gives the page.
import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import { shellStylesheets } from '@foliwake/release-formats/descriptor';
import { pageTemplate } from '@foliwake/release-formats/templates';

import type { PageResult } from '../content/page.js';
import type { SiteCode } from '../content/site-code.js';
import { renderPageShell } from './html.js';

/**
 * The local shell of a compiled page, with what the site code gives it: the stylesheets of its blocks, its
 * template and the page fields site.yaml names in <head>.
 */
export function localPageHtml(page: PageResult, lang: string, siteCode: SiteCode | null, descriptor: unknown): string {
  const componentCss = page.components.length > 0 ? shellStylesheets(page.components, descriptor) : [];
  const template = pageTemplate(page.template, siteCode?.templates);
  const htmlContract = HTML_CONTRACT;
  const headFields = siteCode?.headFields;
  return renderPageShell({ page, lang: page.lang ?? lang, htmlContract, componentCss, template, headFields });
}
