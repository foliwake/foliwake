// Settings of a Google Docs source: the plugin's pure semantic validation, the normalized shape, and the IDs
// derived from it (native IDs, binding, document paths). The document-to-page mapping is reviewed
// configuration. Nothing here reads the network or a secret; the schema is in settings-schema.ts.
import { createHash } from 'node:crypto';

import type { ConfigValidation, FieldDiagnostic } from 'foliwake/plugin-api';

import { DRIVE_ID, MAX_PAGES, TAB_ID } from './settings-schema.js';

export { configSchema, DRIVE_ID, MAX_PAGES, TAB_ID } from './settings-schema.js';

export interface PageMapping {
  documentId: string;
  tabId: string | null;
  path: string;
  title: string | null;
  description: string | null;
  lang: string | null;
  /** position in settings.pages */
  index: number;
}

export interface Settings {
  auth: 'service-account' | 'oauth-refresh-token';
  folderId: string | null;
  unmappedDocuments: 'error' | 'ignore';
  pages: PageMapping[];
}

// The content contract's rules (engine re-validates): content-components.md §2.3, `lang`.
const PATH = /^(?:\/|(?:\/[a-z0-9]+(?:[-_][a-z0-9]+)*)+)$/;
const PATH_RULE =
  'a normalized site path such as /guides/intro (lowercase letters and digits, joined by single - or _)';
const RESERVED = ['/media', '/components', '/scripts', '/styles', '/_dev', '/code', '/_preview'];
const LANG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const PAGE_KEYS = ['documentId', 'tabId', 'path', 'title', 'description', 'lang'];

const isRecord = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
const optionalText = (v: unknown) => (typeof v === 'string' ? v : null);

type Bad = (field: string, message: string) => void;

/** What the checks of "pages" remember across entries. */
interface PagesSeen {
  paths: Map<string, number>;
  targets: Map<string, number>;
  tabbed: Map<string, Set<boolean>>;
}

/** The top-level settings besides "pages". */
function checkSource(settings: Readonly<Record<string, unknown>>, bad: Bad): void {
  if (settings.auth !== 'service-account' && settings.auth !== 'oauth-refresh-token') {
    bad('auth', '"auth" must be service-account or oauth-refresh-token');
  }
  const folderId = settings.folderId;
  if (folderId !== undefined && (typeof folderId !== 'string' || !DRIVE_ID.test(folderId))) {
    bad('folderId', '"folderId" must be a Google Drive folder ID');
  }
  const unmapped = settings.unmappedDocuments;
  if (unmapped !== undefined) {
    if (unmapped !== 'error' && unmapped !== 'ignore') {
      bad('unmappedDocuments', '"unmappedDocuments" must be error or ignore');
    } else if (folderId === undefined) {
      bad('unmappedDocuments', '"unmappedDocuments" applies only together with "folderId"');
    }
  }
}

/** The page path of entry `i`: normalized, not reserved, not repeated. */
function checkPath(path: unknown, i: number, field: (name: string) => string, seen: PagesSeen, bad: Bad): void {
  if (typeof path !== 'string' || path.length > 200 || !PATH.test(path)) {
    bad(field('path'), `"${field('path')}" must be ${PATH_RULE}`);
  } else if (RESERVED.some((r) => path === r || path.startsWith(`${r}/`))) {
    bad(field('path'), `"${field('path')}" uses a reserved prefix`);
  } else if (seen.paths.has(path)) {
    bad(field('path'), `"${field('path')}" repeats the path of pages[${seen.paths.get(path)}]`);
  } else seen.paths.set(path, i);
}

/** Entry `i` maps a document (tab) no other entry maps, and a document is mapped with tab IDs or without. */
function checkTarget(
  documentId: string,
  tabId: unknown,
  i: number,
  field: (name: string) => string,
  seen: PagesSeen,
  bad: Bad,
): void {
  const target = `${documentId}#${typeof tabId === 'string' ? tabId : ''}`;
  if (seen.targets.has(target)) {
    const what = typeof tabId === 'string' ? ' tab' : '';
    bad(`pages[${i}]`, `pages[${i}] maps the same document${what} as pages[${seen.targets.get(target)}]`);
  } else seen.targets.set(target, i);
  const kinds = seen.tabbed.get(documentId) ?? new Set();
  kinds.add(typeof tabId === 'string');
  seen.tabbed.set(documentId, kinds);
  if (kinds.size > 1 && kinds.has(false)) {
    const message =
      `document ${documentId} is mapped both with and without a tab ID; ` +
      'give every entry of this document its tabId';
    bad(field('tabId'), message);
  }
}

/** One entry of "pages". */
function checkPage(page: unknown, i: number, seen: PagesSeen, bad: Bad): void {
  const field = (name: string) => `pages[${i}].${name}`;
  if (!isRecord(page)) {
    bad(`pages[${i}]`, `pages[${i}] must be an object`);
    return;
  }
  const p = page as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!PAGE_KEYS.includes(key)) bad(field(key), `unknown setting "${field(key)}"`);
  }
  const documentId = p.documentId;
  if (typeof documentId !== 'string' || !DRIVE_ID.test(documentId)) {
    bad(field('documentId'), `"${field('documentId')}" must be a Google document ID`);
  }
  const tabId = p.tabId;
  if (tabId !== undefined && (typeof tabId !== 'string' || !TAB_ID.test(tabId))) {
    bad(field('tabId'), `"${field('tabId')}" must be a Google Docs tab ID such as t.0`);
  }
  checkPath(p.path, i, field, seen, bad);
  for (const name of ['title', 'description']) {
    const value = p[name];
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
      bad(field(name), `"${field(name)}" must be non-empty text`);
    }
  }
  const lang = p.lang;
  if (lang !== undefined && (typeof lang !== 'string' || !LANG.test(lang))) {
    bad(field('lang'), `"${field('lang')}" must be a BCP 47 language tag such as ru or en-GB`);
  }
  if (typeof documentId === 'string' && DRIVE_ID.test(documentId)) checkTarget(documentId, tabId, i, field, seen, bad);
}

/**
 * Pure semantic validation (after the engine's schema check, but defensive
 * against anything).
 */
export function validateSettings(settings: Readonly<Record<string, unknown>>): ConfigValidation {
  const diagnostics: FieldDiagnostic[] = [];
  const bad: Bad = (field, message) => diagnostics.push({ field, code: 'SOURCE_CONFIG_INVALID', message });
  checkSource(settings, bad);
  const pages = settings.pages;
  if (!Array.isArray(pages) || pages.length === 0)
    bad('pages', '"pages" must list at least one document-to-page mapping');
  else if (pages.length > MAX_PAGES) bad('pages', `"pages" may list at most ${MAX_PAGES} entries`);
  else {
    const seen: PagesSeen = { paths: new Map(), targets: new Map(), tabbed: new Map() };
    for (const [i, page] of pages.entries()) {
      checkPage(page, i, seen, bad);
    }
  }
  return diagnostics.length ? { ok: false, diagnostics } : { ok: true };
}

/** The validated settings in a normalized shape. Call only after validateSettings() returned ok. */
export function normalizeSettings(settings: Readonly<Record<string, unknown>>): Settings {
  const pages = settings.pages as Array<Record<string, unknown>>;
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
 */
export function nativeIdOf(mapping: { documentId: string; tabId: string | null }): string {
  return mapping.tabId === null ? mapping.documentId : `${mapping.documentId}#${mapping.tabId}`;
}

/**
 * The upstream binding: the folder, or (documents-only) the set of mapped
 * document IDs. Secret-free; a branch-like revision is never part of it.
 */
export function bindingOf(settings: Settings): string {
  if (settings.folderId !== null) return `google-drive-folder:${settings.folderId}`;
  const ids = [...new Set(settings.pages.map((p) => p.documentId))].sort();
  return `google-docs-set:${createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 32)}`;
}

/**
 * The plugin-chosen document path of a page (source-relative posix): the
 * document ID, plus a short tab hash when a tab is selected. Media of the
 * page live next to it under `<name>-media/`.
 */
export function documentPathOf(mapping: { documentId: string; tabId: string | null }): string {
  const tabHash = (tabId: string) => createHash('sha256').update(tabId).digest('hex').slice(0, 10);
  const base = mapping.tabId === null ? mapping.documentId : `${mapping.documentId}--t${tabHash(mapping.tabId)}`;
  return `${base}.md`;
}
