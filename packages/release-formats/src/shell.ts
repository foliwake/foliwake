// The page shell record of a code release.
import type { SiteChrome } from './site-chrome.js';

/** code/<cd>/shell.json (contract §3.2), generated for every code release. */
export interface ShellRecord {
  schema: 'page-shell/1';
  html_contract: number;
  lang: string;
  stylesheets: string[];
  module_scripts: string[];
  metadata_fields: string[];
  /**
   * The page fields each page names in <head> (site.yaml `head.fields`, page-fields.ts). Only in the shell
   * of a release whose site.yaml lists some, so every other shell.json keeps its bytes.
   */
  page_fields?: string[];
  /**
   * The fragment page of each landmark every page gets (site.yaml `chrome`, site-chrome.ts). Only in the
   * shell of a release whose site.yaml has it, so every other shell.json keeps its bytes.
   */
  chrome?: SiteChrome;
}
