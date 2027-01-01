// The page shell record of a code release.
import type { LanguageSettings } from './language-settings.js';
import type { SiteChrome } from './site-chrome.js';
import type { SiteHead } from './site-head.js';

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
  /**
   * The icons, theme colour and social preview defaults of every page (site.yaml `head`, site-head.ts). Only
   * in the shell of a release whose site.yaml has some, so every other shell.json keeps its bytes.
   */
  head?: SiteHead;
  /**
   * Which pages are one page in several languages (site.yaml `languages`, language-settings.ts), as the file was
   * read. A preview goes by it, so that it reads no settings file. Only in the shell of a release whose site.yaml
   * has the lines, so every other shell.json keeps its bytes.
   */
  languages?: LanguageSettings;
}
