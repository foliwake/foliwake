// Settings of the drupal plugin: the declarative schema, pure validation,
// normalization and the upstream binding. No I/O, no network, no secrets:
// the HTTP Basic credentials are credential REFERENCES (environment variable
// names) that the engine resolves; they are never settings.
//
// Scope (step 1, owner decisions DR-9 … DR-11): published `article`
// nodes of one Drupal site, read through core JSON:API, in the configured
// languages; one generated article list page per language (L1).

/**
 * @typedef {import('foliwake/plugin-api').FieldDiagnostic} FieldDiagnostic
 * @typedef {import('foliwake/plugin-api').ObjectSchema} ObjectSchema
 * @typedef {{ langcode: string, drupalPrefix: string, pathPrefix: string, listTitle: string }} Language
 * @typedef {Readonly<{ baseUrl: string, languages: ReadonlyArray<Readonly<Language>>, list: boolean, listPath: string }>} DrupalSettings
 */

/** Drupal language code (also a valid BCP 47 tag for the page `lang`). */
const LANGCODE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/;
/** One URL path segment of a language prefix ('' = no prefix). */
const PREFIX = /^([a-z0-9]+(-[a-z0-9]+)*)?$/;
/** A normalized page path (content contract §2.3), not the root. */
const PAGE_PATH = /^(\/[a-z0-9]+([-_][a-z0-9]+)*)+$/;
const RESERVED = ['/media', '/components', '/scripts', '/styles', '/_dev', '/code', '/_preview'];
const KNOWN = new Set(['baseUrl', 'languages', 'list', 'listPath']);
const LANGUAGE_KEYS = new Set(['langcode', 'drupalPrefix', 'pathPrefix', 'listTitle']);
const CONTROL = /[\u0000-\u001f\u007f]/;

export const DEFAULT_LIST_PATH = '/articles';
const DEFAULT_LIST_TITLE = 'Articles';

/** @type {ObjectSchema} */
export const configSchema = {
  type: 'object',
  title: 'Drupal (JSON:API)',
  properties: {
    baseUrl: {
      type: 'string',
      title: 'Drupal site address',
      description: 'The Drupal site root, e.g. https://cms.example.org (http or https, no user name, password, query or fragment). JSON:API is read below it; images are downloaded only from this same address.',
      minLength: 8,
      maxLength: 300,
      kind: 'url',
    },
    languages: {
      type: 'array',
      title: 'Languages',
      description: 'The languages to publish, the first one being the default. A node without a translation in a language creates no page in it.',
      maxItems: 10,
      items: {
        type: 'object',
        title: 'Language',
        properties: {
          langcode: { type: 'string', title: 'Drupal language code', description: 'e.g. en, es, pt-br', minLength: 2, maxLength: 24, pattern: LANGCODE.source },
          drupalPrefix: { type: 'string', title: 'Drupal URL prefix', description: 'The prefix Drupal puts before paths and JSON:API in this language (e.g. "es" for /es/jsonapi); empty when none. Default: the language code.', maxLength: 40, pattern: PREFIX.source },
          pathPrefix: { type: 'string', title: 'Website path prefix', description: 'The prefix of this language\'s pages on the website (e.g. "es" for /es/articles/…); empty for none. Default: empty for the first language, the language code for the others.', maxLength: 40, pattern: PREFIX.source },
          listTitle: { type: 'string', title: 'Article list title', description: 'The heading of the generated article list page in this language. Default: "Articles".', minLength: 1, maxLength: 200 },
        },
        required: ['langcode'],
      },
    },
    list: {
      type: 'boolean',
      title: 'Generate the article list page',
      description: 'One generated page per language listing the published articles, newest first (default true). It is published only when selected explicitly.',
    },
    listPath: {
      type: 'string',
      title: 'Article list path',
      description: 'The path of the generated list page without a language prefix (default /articles).',
      minLength: 2,
      maxLength: 150,
      pattern: PAGE_PATH.source,
    },
  },
  required: ['baseUrl', 'languages'],
};

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The base URL without a trailing slash, or a reason it is refused.
 * @param {unknown} value
 * @returns {{ ok: true, value: string } | { ok: false, message: string }}
 */
export function parseBaseUrl(value) {
  if (typeof value !== 'string' || CONTROL.test(value) || /\s/.test(value)) return { ok: false, message: '"baseUrl" must be an http(s) URL without spaces' };
  /** @type {URL} */
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: '"baseUrl" is not a valid URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, message: '"baseUrl" must start with http:// or https://' };
  if (url.username !== '' || url.password !== '') return { ok: false, message: '"baseUrl" must not contain a user name or password; use the credential references instead' };
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) return { ok: false, message: '"baseUrl" must not contain a query string or fragment' };
  if (value.includes('%')) return { ok: false, message: '"baseUrl" must not contain percent-encoded characters' };
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname !== '' && !/^(\/[A-Za-z0-9._~-]+)+$/.test(pathname)) return { ok: false, message: '"baseUrl" has an unusable path' };
  return { ok: true, value: `${url.protocol}//${url.host}${pathname}` };
}

/**
 * Pure check of settings that already passed the engine's schema check
 * (or did not: unknown keys and types are reported here too).
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {{ ok: true } | { ok: false, diagnostics: FieldDiagnostic[] }}
 */
export function validateSettings(settings) {
  /** @type {FieldDiagnostic[]} */
  const out = [];
  const fail = (/** @type {string} */ field, /** @type {string} */ message) => out.push({ field, code: 'SOURCE_CONFIG_INVALID', message });
  if (!isRecord(settings)) return { ok: false, diagnostics: [{ field: 'settings', code: 'SOURCE_CONFIG_INVALID', message: 'settings must be an object' }] };
  for (const key of Object.keys(settings)) if (!KNOWN.has(key)) fail(key, `unknown setting "${key}"`);
  const base = parseBaseUrl(settings.baseUrl);
  if (!base.ok) fail('baseUrl', base.message);
  const languages = settings.languages;
  if (!Array.isArray(languages) || languages.length === 0 || languages.length > 10) fail('languages', '"languages" must list 1 to 10 languages');
  else {
    const codes = new Set();
    const pathPrefixes = new Set();
    for (const [i, raw] of languages.entries()) {
      const field = `languages[${i}]`;
      if (!isRecord(raw)) {
        fail(field, 'each language must be an object with a "langcode"');
        continue;
      }
      for (const key of Object.keys(raw)) if (!LANGUAGE_KEYS.has(key)) fail(`${field}.${key}`, `unknown language setting "${key}"`);
      const { langcode, drupalPrefix, pathPrefix, listTitle } = raw;
      if (typeof langcode !== 'string' || !LANGCODE.test(langcode)) fail(`${field}.langcode`, 'the language code must be lower-case letters, e.g. "en" or "pt-br"');
      else if (codes.has(langcode)) fail(`${field}.langcode`, `language "${langcode}" is listed twice`);
      else codes.add(langcode);
      if (drupalPrefix !== undefined && (typeof drupalPrefix !== 'string' || !PREFIX.test(drupalPrefix))) fail(`${field}.drupalPrefix`, 'the Drupal prefix must be one path segment of lower-case letters, digits and hyphens, or empty');
      if (pathPrefix !== undefined && (typeof pathPrefix !== 'string' || !PREFIX.test(pathPrefix))) fail(`${field}.pathPrefix`, 'the website prefix must be one path segment of lower-case letters, digits and hyphens, or empty');
      if (listTitle !== undefined && (typeof listTitle !== 'string' || listTitle.trim() === '' || listTitle.length > 200 || CONTROL.test(listTitle))) fail(`${field}.listTitle`, 'the list title must be non-empty text of at most 200 characters');
      if (typeof langcode === 'string' && LANGCODE.test(langcode)) {
        const effective = pathPrefix ?? (i === 0 ? '' : langcode);
        if (typeof effective === 'string') {
          if (pathPrefixes.has(effective)) fail(`${field}.pathPrefix`, `two languages use the website prefix "${effective}"`);
          pathPrefixes.add(effective);
          if (effective !== '' && RESERVED.some((r) => r === `/${effective}`)) fail(`${field}.pathPrefix`, `"/${effective}" is a reserved route`);
        }
      }
    }
  }
  if (settings.list !== undefined && typeof settings.list !== 'boolean') fail('list', '"list" must be true or false');
  const listPath = settings.listPath;
  if (listPath !== undefined) {
    if (typeof listPath !== 'string' || !PAGE_PATH.test(listPath) || listPath.length > 150) fail('listPath', '"listPath" must be a normalized path such as /articles');
    else if (RESERVED.some((r) => listPath === r || listPath.startsWith(`${r}/`))) fail('listPath', `"${listPath}" is a reserved route`);
  }
  return out.length ? { ok: false, diagnostics: out } : { ok: true };
}

/**
 * Valid settings with every default applied (call validateSettings first).
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {DrupalSettings}
 */
export function normalizeSettings(settings) {
  const base = parseBaseUrl(settings.baseUrl);
  if (!base.ok) throw new Error(base.message);
  const raw = /** @type {Array<Record<string, unknown>>} */ (settings.languages);
  const languages = raw.map((l, i) => {
    const langcode = String(l.langcode);
    return {
      langcode,
      drupalPrefix: typeof l.drupalPrefix === 'string' ? l.drupalPrefix : langcode,
      pathPrefix: typeof l.pathPrefix === 'string' ? l.pathPrefix : i === 0 ? '' : langcode,
      listTitle: typeof l.listTitle === 'string' ? l.listTitle.trim() : DEFAULT_LIST_TITLE,
    };
  });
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
 * @param {DrupalSettings} settings
 */
export function bindingOf(settings) {
  const url = new URL(settings.baseUrl);
  return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}#node--article`;
}
