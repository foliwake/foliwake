// Settings of the drupal plugin: pure validation, normalization and the upstream binding (the schema
// is config-schema.ts). No I/O, no network, no secrets: the HTTP Basic credentials are credential
// REFERENCES (environment variable names) that the engine resolves; they are never settings.
// Scope (owner decisions DR-9 … DR-11): published `article` nodes of one Drupal site, read through
// core JSON:API, in the configured languages; one generated article list page per language (L1).
import type { FieldDiagnostic } from 'foliwake/plugin-api';

import { CONTROL, LANGCODE, PAGE_PATH, PREFIX, RESERVED } from './rules.js';

export { configSchema } from './config-schema.js';

export type Language = { langcode: string; drupalPrefix: string; pathPrefix: string; listTitle: string };
export type DrupalSettings = Readonly<{
  baseUrl: string;
  languages: ReadonlyArray<Readonly<Language>>;
  list: boolean;
  listPath: string;
}>;

type Fail = (field: string, message: string) => void;
type BaseUrl = { ok: true; value: string } | { ok: false; message: string };

const KNOWN = new Set(['baseUrl', 'languages', 'list', 'listPath']);
const LANGUAGE_KEYS = new Set(['langcode', 'drupalPrefix', 'pathPrefix', 'listTitle']);

export const DEFAULT_LIST_PATH = '/articles';
const DEFAULT_LIST_TITLE = 'Articles';

const USER_IN_URL_MESSAGE = '"baseUrl" must not contain a user name or password; use the credential references instead';
const LANGCODE_MESSAGE = 'the language code must be lower-case letters, e.g. "en" or "pt-br"';
const DRUPAL_PREFIX_MESSAGE =
  'the Drupal prefix must be one path segment of lower-case letters, digits and hyphens, or empty';
const PATH_PREFIX_MESSAGE =
  'the website prefix must be one path segment of lower-case letters, digits and hyphens, or empty';
const LIST_TITLE_MESSAGE = 'the list title must be non-empty text of at most 200 characters';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The base URL without a trailing slash, or a reason it is refused. */
export function parseBaseUrl(value: unknown): BaseUrl {
  if (typeof value !== 'string' || CONTROL.test(value) || /\s/.test(value)) {
    return { ok: false, message: '"baseUrl" must be an http(s) URL without spaces' };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: '"baseUrl" is not a valid URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, message: '"baseUrl" must start with http:// or https://' };
  }
  if (url.username !== '' || url.password !== '') return { ok: false, message: USER_IN_URL_MESSAGE };
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) {
    return { ok: false, message: '"baseUrl" must not contain a query string or fragment' };
  }
  if (value.includes('%')) return { ok: false, message: '"baseUrl" must not contain percent-encoded characters' };
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname !== '' && !/^(\/[A-Za-z0-9._~-]+)+$/.test(pathname)) {
    return { ok: false, message: '"baseUrl" has an unusable path' };
  }
  return { ok: true, value: `${url.protocol}//${url.host}${pathname}` };
}

/** Whether a listTitle that is set is unusable. */
const isBadListTitle = (listTitle: unknown): boolean =>
  typeof listTitle !== 'string' || listTitle.trim() === '' || listTitle.length > 200 || CONTROL.test(listTitle);

/** Whether a prefix that is set is unusable. */
const isBadPrefix = (prefix: unknown): boolean => typeof prefix !== 'string' || !PREFIX.test(prefix);

/** The website prefix a valid language entry ends up with must be unique and not a reserved route. */
function checkEffectivePrefix(
  { langcode, pathPrefix }: { langcode: unknown; pathPrefix: unknown },
  i: number,
  field: string,
  pathPrefixes: Set<string>,
  fail: Fail,
): void {
  if (typeof langcode !== 'string' || !LANGCODE.test(langcode)) return;
  const effective = pathPrefix ?? (i === 0 ? '' : langcode);
  if (typeof effective !== 'string') return;
  if (pathPrefixes.has(effective)) fail(`${field}.pathPrefix`, `two languages use the website prefix "${effective}"`);
  pathPrefixes.add(effective);
  if (effective !== '' && RESERVED.some((r) => r === `/${effective}`)) {
    fail(`${field}.pathPrefix`, `"/${effective}" is a reserved route`);
  }
}

/** Problems of one `languages[i]` entry, through `fail`. */
function checkLanguage(raw: unknown, i: number, codes: Set<string>, pathPrefixes: Set<string>, fail: Fail): void {
  const field = `languages[${i}]`;
  if (!isRecord(raw)) {
    fail(field, 'each language must be an object with a "langcode"');
    return;
  }
  for (const key of Object.keys(raw)) {
    if (!LANGUAGE_KEYS.has(key)) fail(`${field}.${key}`, `unknown language setting "${key}"`);
  }
  const { langcode, drupalPrefix, pathPrefix, listTitle } = raw;
  if (typeof langcode !== 'string' || !LANGCODE.test(langcode)) fail(`${field}.langcode`, LANGCODE_MESSAGE);
  else if (codes.has(langcode)) fail(`${field}.langcode`, `language "${langcode}" is listed twice`);
  else codes.add(langcode);
  if (drupalPrefix !== undefined && isBadPrefix(drupalPrefix)) fail(`${field}.drupalPrefix`, DRUPAL_PREFIX_MESSAGE);
  if (pathPrefix !== undefined && isBadPrefix(pathPrefix)) fail(`${field}.pathPrefix`, PATH_PREFIX_MESSAGE);
  if (listTitle !== undefined && isBadListTitle(listTitle)) fail(`${field}.listTitle`, LIST_TITLE_MESSAGE);
  // The values read above, once: a settings object is read exactly as before.
  checkEffectivePrefix({ langcode, pathPrefix }, i, field, pathPrefixes, fail);
}

/** Problems of `languages`, through `fail`. */
function checkLanguages(languages: unknown, fail: Fail): void {
  if (!Array.isArray(languages) || languages.length === 0 || languages.length > 10) {
    fail('languages', '"languages" must list 1 to 10 languages');
    return;
  }
  const codes = new Set<string>();
  const pathPrefixes = new Set<string>();
  for (const [i, raw] of languages.entries()) {
    checkLanguage(raw, i, codes, pathPrefixes, fail);
  }
}

/** Problems of `listPath`, through `fail`. */
function checkListPath(listPath: unknown, fail: Fail): void {
  if (listPath === undefined) return;
  if (typeof listPath !== 'string' || !PAGE_PATH.test(listPath) || listPath.length > 150) {
    fail('listPath', '"listPath" must be a normalized path such as /articles');
  } else if (RESERVED.some((r) => listPath === r || listPath.startsWith(`${r}/`))) {
    fail('listPath', `"${listPath}" is a reserved route`);
  }
}

/**
 * Pure check of settings that already passed the engine's schema check
 * (or did not: unknown keys and types are reported here too).
 */
export function validateSettings(
  settings: Readonly<Record<string, unknown>>,
): { ok: true } | { ok: false; diagnostics: FieldDiagnostic[] } {
  const out: FieldDiagnostic[] = [];
  const fail: Fail = (field, message) => {
    out.push({ field, code: 'SOURCE_CONFIG_INVALID', message });
  };
  if (!isRecord(settings)) {
    const diagnostic = { field: 'settings', code: 'SOURCE_CONFIG_INVALID', message: 'settings must be an object' };
    return { ok: false, diagnostics: [diagnostic] };
  }
  for (const key of Object.keys(settings)) {
    if (!KNOWN.has(key)) fail(key, `unknown setting "${key}"`);
  }
  const base = parseBaseUrl(settings.baseUrl);
  if (!base.ok) fail('baseUrl', base.message);
  checkLanguages(settings.languages, fail);
  if (settings.list !== undefined && typeof settings.list !== 'boolean') fail('list', '"list" must be true or false');
  checkListPath(settings.listPath, fail);
  return out.length ? { ok: false, diagnostics: out } : { ok: true };
}

/** One language entry with its defaults (`i`: its position; the first has no website prefix). */
function normalizeLanguage(l: Record<string, unknown>, i: number): Language {
  const langcode = String(l.langcode);
  return {
    langcode,
    drupalPrefix: typeof l.drupalPrefix === 'string' ? l.drupalPrefix : langcode,
    pathPrefix: typeof l.pathPrefix === 'string' ? l.pathPrefix : i === 0 ? '' : langcode,
    listTitle: typeof l.listTitle === 'string' ? l.listTitle.trim() : DEFAULT_LIST_TITLE,
  };
}

/** Valid settings with every default applied (call validateSettings first). */
export function normalizeSettings(settings: Readonly<Record<string, unknown>>): DrupalSettings {
  const base = parseBaseUrl(settings.baseUrl);
  if (!base.ok) throw new Error(base.message);
  const raw = settings.languages as Array<Record<string, unknown>>;
  const languages = raw.map(normalizeLanguage);
  return Object.freeze({
    baseUrl: base.value,
    languages: Object.freeze(languages.map((l) => Object.freeze(l))),
    list: settings.list !== false,
    listPath: typeof settings.listPath === 'string' ? settings.listPath : DEFAULT_LIST_PATH,
  });
}

/**
 * The stable upstream identity: the site address and the content type.
 * Languages, prefixes and the list are mapping choices, not identity.
 */
export function bindingOf(settings: DrupalSettings): string {
  const url = new URL(settings.baseUrl);
  return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}#node--article`;
}
