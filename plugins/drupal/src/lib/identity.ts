// Identity and paths of drupal pages: an article page is (node UUID, langcode) → native ID
// "<uuid>:<langcode>"; the generated list page of a language is "list:<langcode>". An article's page
// path is its URL alias (or /node/<id>) with the language's website prefix.
import { isUuid } from './convert-temporary.js';
import type { Member } from './members.js';
import { PAGE_PATH, PAGE_PATH_RULE, isReservedPath } from './rules.js';
import type { Language } from './settings.js';
import { languageOf, listPathOf, pagePath, type Site } from './site.js';

export type ParsedNativeId = { kind: 'article'; uuid: string; lang: Language } | { kind: 'list'; lang: Language };
export type PathOf = { ok: true; path: string } | { ok: false; message: string; fix: string };

export const nativeIdOf = (m: Member): string => `${m.uuid}:${m.langcode}`;

/** What a native ID names in this source's configuration, or null. */
export function parseNativeId(site: Site, nativeId: string): ParsedNativeId | null {
  const list = /^list:([a-z0-9-]+)$/.exec(nativeId);
  if (list) {
    const lang = languageOf(site, list[1] as string);
    return lang && site.settings.list ? { kind: 'list', lang } : null;
  }
  const article = /^([0-9a-f-]{36}):([a-z0-9-]+)$/.exec(nativeId);
  if (!article || !isUuid(article[1] as string)) return null;
  const lang = languageOf(site, article[2] as string);
  return lang ? { kind: 'article', uuid: article[1] as string, lang } : null;
}

/** A page path close to `alias` that follows the rules, for the fix text ('' when none is left). */
const suggestedPath = (alias: string): string =>
  alias
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9/]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/-+/g, '-')
    .replace(/(^|\/)-|-($|\/)/g, '$1$2')
    .replace(/\/$/, '');

/** The page path of a member, or the reason it has none. */
export function pathOf(site: Site, m: Member): PathOf {
  const lang = languageOf(site, m.langcode) as Language;
  const alias = m.alias ?? `/node/${m.nid}`;
  const full = pagePath(lang, alias);
  const shown = JSON.stringify(alias);
  if (!PAGE_PATH.test(full) || full.length > 200) {
    const suggestion = suggestedPath(alias);
    return {
      ok: false,
      message: `the URL alias ${shown} is not a valid page path (${PAGE_PATH_RULE})`,
      fix: `Change the URL alias in Drupal, e.g. to ${suggestion || '/articles/…'}.`,
    };
  }
  if (isReservedPath(full)) {
    return {
      ok: false,
      message: `the URL alias ${shown} uses a reserved route`,
      fix: 'Change the URL alias in Drupal.',
    };
  }
  if (site.settings.list && full === listPathOf(site, lang)) {
    return {
      ok: false,
      message: `the URL alias ${shown} is the generated article list path`,
      fix: 'Change the URL alias in Drupal or the list path setting.',
    };
  }
  return { ok: true, path: full };
}
