// The Drupal site one session reads: its settings, the request headers (with HTTP Basic when set), the
// site origin, and the addresses derived from a language (JSON:API base, page paths, list path).
// Every session module receives it explicitly.
import type { DrupalSettings, Language } from './settings.js';

/** Changes whenever the generated Markdown for the same input changes. */
export const NORMALIZATION_VERSION = 'drupal-article-1';

export type Site = {
  settings: DrupalSettings;
  /** The source ID, for diagnostics. */
  sourceId: string;
  headers: Record<string, string>;
  /** The origin of the site address (scheme, host, port). */
  origin: string;
};

/** The configured language with this code, or null. */
export const languageOf = (site: Site, code: string): Language | null =>
  site.settings.languages.find((l) => l.langcode === code) ?? null;

/** The JSON:API base address in a language (with its Drupal prefix). */
export const apiBase = (site: Site, lang: Language): string =>
  `${site.settings.baseUrl}${lang.drupalPrefix ? `/${lang.drupalPrefix}` : ''}/jsonapi`;

/** A page path in a language (with its website prefix). */
export const pagePath = (lang: Language, path: string): string =>
  `${lang.pathPrefix ? `/${lang.pathPrefix}` : ''}${path}`;

/** The path of a language's generated list page. */
export const listPathOf = (site: Site, lang: Language): string => pagePath(lang, site.settings.listPath);
