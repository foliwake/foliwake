// Settings of a Google Docs source: the declarative schema (rendered and
// checked by the engine) and the plugin's pure semantic validation. The
// document-to-page mapping is reviewed configuration: every published page
// names its Google document (and tab), its final site path and optional
// title/description/language. Nothing here reads the network or a secret.
import { createHash } from 'node:crypto';

/** @typedef {import('foliwake/plugin-api').ObjectSchema} ObjectSchema */
/** @typedef {import('foliwake/plugin-api').FieldDiagnostic} FieldDiagnostic */
/** @typedef {import('foliwake/plugin-api').ConfigValidation} ConfigValidation */

/**
 * @typedef {object} PageMapping
 * @property {string} documentId
 * @property {string | null} tabId
 * @property {string} path
 * @property {string | null} title
 * @property {string | null} description
 * @property {string | null} lang
 * @property {number} index position in settings.pages
 */

/**
 * @typedef {object} Settings
 * @property {'service-account' | 'oauth-refresh-token'} auth
 * @property {string | null} folderId
 * @property {'error' | 'ignore'} unmappedDocuments
 * @property {PageMapping[]} pages
 */

// Drive file IDs: URL-safe base64 alphabet. Tab IDs as Google returns them (e.g. "t.0", "t.kx3a9b").
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
export const TAB_ID = /^[A-Za-z0-9._-]{1,128}$/;
// The content contract's rules (engine re-validates): content-components.md §2.3, `lang`.
const PATH = /^(?:\/|(?:\/[a-z0-9]+(?:[-_][a-z0-9]+)*)+)$/;
const PATH_RULE = 'a normalized site path such as /guides/intro (lowercase letters and digits, joined by single - or _)';
const RESERVED = ['/media', '/components', '/scripts', '/styles', '/_dev', '/code', '/_preview'];
const LANG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
export const MAX_PAGES = 500;

/** @type {ObjectSchema} */
export const configSchema = {
  type: 'object',
  title: 'Google Docs',
  properties: {
    auth: {
      type: 'string',
      title: 'Authentication',
      description: 'service-account: a JSON key of a service account the folder/documents are shared with (Viewer). oauth-refresh-token: an OAuth client plus a refresh token a user granted for the read-only scopes.',
      enum: ['service-account', 'oauth-refresh-token'],
    },
    folderId: {
      type: 'string',
      title: 'Drive folder ID',
      description: 'Optional. The Google Docs directly in this folder are discovered (not recursive). Without it, exactly the documents named in "pages" are read.',
      pattern: DRIVE_ID.source,
      minLength: 10,
      maxLength: 200,
    },
    unmappedDocuments: {
      type: 'string',
      title: 'Documents without a page mapping',
      description: 'With a folder: "error" (default) reports a document of the folder that has no entry in "pages" as an error; "ignore" leaves it out of the sync.',
      enum: ['error', 'ignore'],
    },
    pages: {
      type: 'array',
      title: 'Pages',
      description: 'The reviewed document-to-page mapping: one entry per published page.',
      maxItems: MAX_PAGES,
      items: {
        type: 'object',
        title: 'Page',
        properties: {
          documentId: { type: 'string', title: 'Document ID', description: 'The ID in the document URL (docs.google.com/document/d/<ID>/edit).', pattern: DRIVE_ID.source, minLength: 10, maxLength: 200 },
          tabId: { type: 'string', title: 'Tab ID', description: 'Required when the document has more than one tab (the "tab=" value of the tab URL, e.g. t.0).', pattern: TAB_ID.source, minLength: 1, maxLength: 128 },
          path: { type: 'string', title: 'Page path', description: 'The final site path, e.g. /guides/getting-started. It must lie inside the URL prefix this source owns.', minLength: 1, maxLength: 200 },
          title: { type: 'string', title: 'Page title', description: 'Optional; defaults to the document name.', minLength: 1, maxLength: 300 },
          description: { type: 'string', title: 'Description', description: 'Optional meta description.', minLength: 1, maxLength: 500 },
          lang: { type: 'string', title: 'Language', description: 'Optional BCP 47 tag (ru, en-GB) when the page language differs from the site.', minLength: 2, maxLength: 35 },
        },
        required: ['documentId', 'path'],
      },
    },
  },
  required: ['auth', 'pages'],
};

const isRecord = (/** @type {unknown} */ v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const optionalText = (/** @type {unknown} */ v) => (typeof v === 'string' ? v : null);

/**
 * Pure semantic validation (after the engine's schema check, but defensive
 * against anything).
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {ConfigValidation}
 */
export function validateSettings(settings) {
  /** @type {FieldDiagnostic[]} */
  const diagnostics = [];
  const bad = (/** @type {string} */ field, /** @type {string} */ message) => diagnostics.push({ field, code: 'SOURCE_CONFIG_INVALID', message });
  if (settings.auth !== 'service-account' && settings.auth !== 'oauth-refresh-token') bad('auth', '"auth" must be service-account or oauth-refresh-token');
  const folderId = settings.folderId;
  if (folderId !== undefined && (typeof folderId !== 'string' || !DRIVE_ID.test(folderId))) bad('folderId', '"folderId" must be a Google Drive folder ID');
  const unmapped = settings.unmappedDocuments;
  if (unmapped !== undefined) {
    if (unmapped !== 'error' && unmapped !== 'ignore') bad('unmappedDocuments', '"unmappedDocuments" must be error or ignore');
    else if (folderId === undefined) bad('unmappedDocuments', '"unmappedDocuments" applies only together with "folderId"');
  }
  const pages = settings.pages;
  if (!Array.isArray(pages) || pages.length === 0) bad('pages', '"pages" must list at least one document-to-page mapping');
  else if (pages.length > MAX_PAGES) bad('pages', `"pages" may list at most ${MAX_PAGES} entries`);
  else {
    const paths = new Map();
    const targets = new Map();
    /** @type {Map<string, Set<boolean>>} */
    const tabbed = new Map();
    for (const [i, page] of pages.entries()) {
      const field = (/** @type {string} */ name) => `pages[${i}].${name}`;
      if (!isRecord(page)) {
        bad(`pages[${i}]`, `pages[${i}] must be an object`);
        continue;
      }
      const p = /** @type {Record<string, unknown>} */ (page);
      for (const key of Object.keys(p)) if (!['documentId', 'tabId', 'path', 'title', 'description', 'lang'].includes(key)) bad(field(key), `unknown setting "${field(key)}"`);
      const documentId = p.documentId;
      if (typeof documentId !== 'string' || !DRIVE_ID.test(documentId)) bad(field('documentId'), `"${field('documentId')}" must be a Google document ID`);
      const tabId = p.tabId;
      if (tabId !== undefined && (typeof tabId !== 'string' || !TAB_ID.test(tabId))) bad(field('tabId'), `"${field('tabId')}" must be a Google Docs tab ID such as t.0`);
      const path = p.path;
      if (typeof path !== 'string' || path.length > 200 || !PATH.test(path)) bad(field('path'), `"${field('path')}" must be ${PATH_RULE}`);
      else if (RESERVED.some((r) => path === r || path.startsWith(`${r}/`))) bad(field('path'), `"${field('path')}" uses a reserved prefix`);
      else if (paths.has(path)) bad(field('path'), `"${field('path')}" repeats the path of pages[${paths.get(path)}]`);
      else paths.set(path, i);
      for (const name of ['title', 'description']) {
        const value = p[name];
        if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) bad(field(name), `"${field(name)}" must be non-empty text`);
      }
      const lang = p.lang;
      if (lang !== undefined && (typeof lang !== 'string' || !LANG.test(lang))) bad(field('lang'), `"${field('lang')}" must be a BCP 47 language tag such as ru or en-GB`);
      if (typeof documentId === 'string' && DRIVE_ID.test(documentId)) {
        const target = `${documentId}#${typeof tabId === 'string' ? tabId : ''}`;
        if (targets.has(target)) bad(`pages[${i}]`, `pages[${i}] maps the same document${typeof tabId === 'string' ? ' tab' : ''} as pages[${targets.get(target)}]`);
        else targets.set(target, i);
        const kinds = tabbed.get(documentId) ?? new Set();
        kinds.add(typeof tabId === 'string');
        tabbed.set(documentId, kinds);
        if (kinds.size > 1 && kinds.has(false)) bad(field('tabId'), `document ${documentId} is mapped both with and without a tab ID; give every entry of this document its tabId`);
      }
    }
  }
  return diagnostics.length ? { ok: false, diagnostics } : { ok: true };
}

/**
 * The validated settings in a normalized shape. Call only after validateSettings() returned ok.
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {Settings}
 */
export function normalizeSettings(settings) {
  const pages = /** @type {Array<Record<string, unknown>>} */ (settings.pages);
  return {
    auth: settings.auth === 'oauth-refresh-token' ? 'oauth-refresh-token' : 'service-account',
    folderId: optionalText(settings.folderId),
    unmappedDocuments: settings.unmappedDocuments === 'ignore' ? 'ignore' : 'error',
    pages: pages.map((p, index) => ({
      documentId: String(p.documentId),
      tabId: optionalText(p.tabId),
      path: String(p.path),
      title: optionalText(p.title),
      description: optionalText(p.description),
      lang: optionalText(p.lang),
      index,
    })),
  };
}

/**
 * The native ID of a page mapping: the Google document ID, plus `#<tabId>`
 * when the mapping selects a tab. It never depends on titles, paths or order.
 * @param {{ documentId: string, tabId: string | null }} mapping
 */
export function nativeIdOf(mapping) {
  return mapping.tabId === null ? mapping.documentId : `${mapping.documentId}#${mapping.tabId}`;
}

/**
 * The upstream binding: the folder, or (documents-only) the set of mapped
 * document IDs. Secret-free; a branch-like revision is never part of it.
 * @param {Settings} settings
 */
export function bindingOf(settings) {
  if (settings.folderId !== null) return `google-drive-folder:${settings.folderId}`;
  const ids = [...new Set(settings.pages.map((p) => p.documentId))].sort();
  return `google-docs-set:${createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 32)}`;
}

/**
 * The plugin-chosen document path of a page (source-relative posix): the
 * document ID, plus a short tab hash when a tab is selected. Media of the
 * page live next to it under `<name>-media/`.
 * @param {{ documentId: string, tabId: string | null }} mapping
 */
export function documentPathOf(mapping) {
  const base = mapping.tabId === null ? mapping.documentId : `${mapping.documentId}--t${createHash('sha256').update(mapping.tabId).digest('hex').slice(0, 10)}`;
  return `${base}.md`;
}
