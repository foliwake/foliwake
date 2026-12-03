// One drupal source session: connection check, discovery, page and media
// reads over core JSON:API (read-only GET through op.fetch only).
//
// Identity: an article page is (node UUID, langcode) → native ID
// "<uuid>:<langcode>"; the generated list page of a language is
// "list:<langcode>". A node without a translation in a configured language
// creates no page there (JSON:API answers such a request with the default
// translation; the plugin drops it, never publishes a fallback copy).
//
// Consistency (observed-current, DR-11): `changed` / the revision ID is a
// signal, not a guarantee. An item's revision covers the node revision and
// `changed`, its media entity (revision and `changed`) and the media's file
// (`changed`, size), so a media-only change changes the article's revision;
// the list page's revision covers every member and the list settings. A page
// read must match the listed revision (the engine rejects a mismatch with
// SOURCE_CHANGED); embedded media fetched separately are re-checked by a
// second node read; every media handle carries the expected media and file
// state, and readMedia refuses (SOURCE_CHANGED, retryable) to return bytes
// that do not match it — a page is never paired with other media.

import { createHash, randomUUID } from 'node:crypto';

// The only door to the temporary HTML → Markdown conversion (see convert-temporary.js).
import { collectEmbeds, destination, escapeInline, escapeLineStart, isUuid, parseFragment, summaryOf, toMarkdown } from './convert-temporary.js';
import { SourceFailure, checkOperation, discard, failureOf, get, isRecord, readDocument } from './http.js';
import { bindingOf } from './settings.js';

/**
 * @typedef {import('foliwake/plugin-api').SessionContext} SessionContext
 * @typedef {import('foliwake/plugin-api').SourceSession} SourceSession
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('foliwake/plugin-api').PageResult} PageResult
 * @typedef {import('foliwake/plugin-api').MediaResult} MediaResult
 * @typedef {import('foliwake/plugin-api').SourceDiagnostic} SourceDiagnostic
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('foliwake/plugin-api').MediaReference} MediaReference
 * @typedef {import('./settings.js').DrupalSettings} DrupalSettings
 * @typedef {import('./settings.js').Language} Language
 * @typedef {import('./convert-temporary.js').Problem} Problem
 * @typedef {{ name: string, alt: string, handle: string, revision: string, fileUuid: string, altRaw: string | null }} Image
 * @typedef {{ uuid: string, nid: number, vid: number, langcode: string, title: string, rawTitle: string, created: string, changed: string, alias: string | null, body: { value: string, format: string | null } | null, revision: string, image: Image | { error: string } | null }} Member
 * @typedef {{ scope: import('foliwake/plugin-api').ScanScope, members: Map<string, Member[]>, complete: boolean }} ScanState
 */

/** Changes whenever the generated Markdown for the same input changes. */
export const NORMALIZATION_VERSION = 'drupal-article-1';
/** Credential field names (environment-variable references in the source). */
export const CREDENTIALS = Object.freeze({ username: 'username', password: 'password' });

const PAGE_SIZE = 50;
const PAGE_PATH = /^(\/[a-z0-9]+([-_][a-z0-9]+)*)+$/;
const PAGE_PATH_RULE = 'lower-case letters and digits, joined by single - or _, per segment';
const RESERVED = ['/media', '/components', '/scripts', '/styles', '/_dev', '/code', '/_preview'];
const IMAGE_TYPES = /** @type {Record<string, string>} */ ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif' });
const INCLUDE = 'field_media_image,field_media_image.field_media_image';

/** Seconds since the epoch of a Drupal ISO date (the value itself when it does not parse). */
const epoch = (/** @type {unknown} */ value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? String(value) : String(Math.floor(ms / 1000));
};
// ---------------------------------------------------------------- observed (contract §3 v2)
//
// What a page read consumed, as raw-value hashes, recorded with the snapshot
// item (PageResult `observed`): Drupal can save WITHOUT a new revision, so the
// vid alone does not pin the title, body, text format or an alt text. The
// integration binds the Drupal freshness proof (inputs.v 2) to these values.
// Hashes are SHA-256 hex of the raw UTF-8 strings exactly as JSON:API returned
// them (before any cleaning or conversion).

const sha256Hex = (/** @type {string} */ text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The media fingerprint: sorted unique "<file uuid> <sha256(raw alt) | ->" lines. @param {Array<{ fileUuid: string, altRaw: string | null }>} media */
const mediaFingerprint = (media) => sha256Hex([...new Set(media.map((m) => `${m.fileUuid} ${m.altRaw === null ? '-' : sha256Hex(m.altRaw)}`))].sort().join('\n'));

/** The raw values of a member. @param {Member} m */
const rawValues = (m) => ({ changed: epoch(m.changed), title_sha256: sha256Hex(m.rawTitle), body_sha256: m.body === null ? null : sha256Hex(m.body.value), body_format: m.body === null ? null : m.body.format });

/** `observed` of an article page: its raw values and the media it used. @param {Member} m @param {Array<{ fileUuid: string, altRaw: string | null }>} media */
const articleObserved = (m, media) => ({ v: '2', ...rawValues(m), media: mediaFingerprint(media) });

/** `observed` of a list page: one hash over every member's raw values, in list order. @param {Member[]} members */
const listObserved = (members) => ({
  v: '2',
  members: sha256Hex(
    JSON.stringify(
      members.map((m) => {
        const r = rawValues(m);
        const image = m.image !== null && !('error' in m.image) ? m.image : null;
        return [m.uuid, r.changed, r.title_sha256, r.body_sha256, r.body_format, image ? image.fileUuid : null, image && image.altRaw !== null ? sha256Hex(image.altRaw) : null];
      }),
    ),
  ),
});

const clean = (/** @type {unknown} */ value) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : '');

/**
 * @param {DrupalSettings} settings
 * @param {SessionContext} ctx
 * @returns {SourceSession}
 */
export function createSession(settings, ctx) {
  const binding = bindingOf(settings);
  const origin = new URL(settings.baseUrl).origin;
  const user = ctx.credentials[CREDENTIALS.username] ?? '';
  const password = ctx.credentials[CREDENTIALS.password] ?? '';
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/vnd.api+json' };
  /** @type {SourceFailure | null} */
  let unusable = null;
  if (user !== '' || password !== '') {
    if (user === '' || password === '') unusable = new SourceFailure('SOURCE_CONFIG_INVALID', 'HTTP Basic needs both credentials: set both the "username" and the "password" references, or neither (anonymous reading of published content)');
    else if (typeof ctx.registerSecret !== 'function') unusable = new SourceFailure('SOURCE_UNSUPPORTED', 'this engine cannot register runtime secrets (registerSecret), which HTTP Basic needs');
    else {
      const token = Buffer.from(`${user}:${password}`, 'utf8').toString('base64');
      // The encoded credentials are a value the engine does not know yet: register them before any use.
      ctx.registerSecret(token);
      ctx.registerSecret(`Basic ${token}`);
      headers.authorization = `Basic ${token}`;
    }
  }
  /** @type {Map<string, ScanState>} */
  const scans = new Map();
  let closed = false;

  const usable = () => {
    if (closed) throw new SourceFailure('SOURCE_UNAVAILABLE', 'the session is closed');
    if (unusable) throw unusable;
  };
  const languageOf = (/** @type {string} */ code) => settings.languages.find((l) => l.langcode === code) ?? null;
  const defaultLanguage = /** @type {Language} */ (settings.languages[0]);
  const apiBase = (/** @type {Language} */ lang) => `${settings.baseUrl}${lang.drupalPrefix ? `/${lang.drupalPrefix}` : ''}/jsonapi`;
  const pagePath = (/** @type {Language} */ lang, /** @type {string} */ path) => `${lang.pathPrefix ? `/${lang.pathPrefix}` : ''}${path}`;
  const listPathOf = (/** @type {Language} */ lang) => pagePath(lang, settings.listPath);

  /**
   * GET a JSON:API document; 404 → null.
   * @param {OperationContext} op
   * @param {string} url
   * @param {string} what
   * @returns {Promise<Record<string, any> | null>}
   */
  const maybeDocument = async (op, url, what) => {
    const response = await get(op, url, headers, what);
    if (response.status === 404) {
      discard(response);
      return null;
    }
    if (response.status !== 200) {
      discard(response);
      throw failureOf(response, what);
    }
    return readDocument(response, what);
  };
  /**
   * GET a JSON:API document; every non-200 answer is a failure.
   * @param {OperationContext} op
   * @param {string} url
   * @param {string} what
   * @returns {Promise<Record<string, any>>}
   */
  const document = async (op, url, what) => {
    const response = await get(op, url, headers, what);
    if (response.status !== 200) {
      discard(response);
      throw failureOf(response, what);
    }
    return readDocument(response, what);
  };

  /**
   * @param {string} code
   * @param {'error' | 'warning'} severity
   * @param {SourceDiagnostic['operation']} operation
   * @param {string | null} nativeId
   * @param {string} message
   * @param {{ origin?: Origin | null, fix?: string | null, retryable?: boolean }} [extra]
   * @returns {SourceDiagnostic}
   */
  const diag = (code, severity, operation, nativeId, message, extra = {}) => ({ code, severity, operation, source: ctx.sourceId, nativeId, origin: extra.origin ?? null, message, fix: extra.fix ?? null, retryable: extra.retryable ?? false });

  /** @param {unknown} error @returns {SourceFailure} */
  const asFailure = (error) => (error instanceof SourceFailure ? error : new SourceFailure('SOURCE_UNAVAILABLE', `unexpected answer from Drupal (${error instanceof Error ? error.name : 'error'})`, { retryable: true }));

  // ---------------------------------------------------------------- JSON:API documents → members

  /** `${type}:${id}` → resource of a document's `included`. @param {Record<string, any>} doc */
  const includedOf = (doc) => {
    /** @type {Map<string, Record<string, any>>} */
    const out = new Map();
    for (const r of Array.isArray(doc.included) ? doc.included : []) if (isRecord(r) && typeof r.type === 'string' && typeof r.id === 'string') out.set(`${r.type}:${r.id}`, r);
    return out;
  };

  /**
   * The lead image of a node (field_media_image → media → file) from `included`.
   * @param {Record<string, any>} node
   * @param {Map<string, Record<string, any>>} included
   * @param {Language} lang
   * @returns {Image | { error: string } | null}
   */
  const leadImage = (node, included, lang) => {
    const ref = node.relationships?.field_media_image?.data;
    if (ref === null || ref === undefined) return null;
    if (!isRecord(ref) || typeof ref.id !== 'string') return { error: 'the article image reference is malformed' };
    if (ref.type !== 'media--image') return { error: `the article image is a ${String(ref.type)} item; only image media are supported` };
    const media = included.get(`media--image:${ref.id}`);
    if (!media) return { error: `the image media item ${ref.id} is not readable (unpublished, deleted or not accessible)` };
    return imageOfMedia(media, included, lang, null);
  };

  /**
   * @param {Record<string, any>} media a media--image resource
   * @param {Map<string, Record<string, any>>} included
   * @param {Language} lang
   * @param {string | null} altOverride
   * @returns {Image | { error: string }}
   */
  const imageOfMedia = (media, included, lang, altOverride) => {
    const fileRef = media.relationships?.field_media_image?.data;
    if (!isRecord(fileRef) || typeof fileRef.id !== 'string') return { error: `the image media item ${media.id} has no image file` };
    const file = included.get(`file--file:${fileRef.id}`);
    if (!file) return { error: `the image file of media item ${media.id} is not readable` };
    const a = media.attributes ?? {};
    const altRaw = typeof fileRef.meta?.alt === 'string' ? fileRef.meta.alt : null;
    const image = imageOfFile(file, lang, altOverride ?? clean(fileRef.meta?.alt), { uuid: String(media.id), vid: Number(a.drupal_internal__vid), changed: String(a.changed) }, altRaw);
    return image;
  };

  /**
   * @param {Record<string, any>} file a file--file resource
   * @param {Language} lang
   * @param {string} alt
   * @param {{ uuid: string, vid: number, changed: string } | null} media
   * @param {string | null} [altRaw] the media item's own stored alt (null for a file embed: its alt is in the body)
   * @returns {Image | { error: string }}
   */
  const imageOfFile = (file, lang, alt, media, altRaw = null) => {
    const a = file.attributes ?? {};
    const mime = typeof a.filemime === 'string' ? a.filemime.toLowerCase() : '';
    const ext = IMAGE_TYPES[mime];
    if (!ext) return { error: `the image file ${String(a.filename ?? file.id)} is ${mime || 'of an unknown type'}; only JPEG, PNG, GIF, WebP and AVIF images are supported` };
    const size = Number(a.filesize);
    if (!Number.isSafeInteger(size) || size < 0) return { error: `the image file ${String(file.id)} has no size` };
    const handle = JSON.stringify({ l: lang.langcode, m: media ? media.uuid : null, mv: media ? media.vid : null, mc: media ? media.changed : null, f: String(file.id), fc: String(a.changed), fs: size, ft: mime });
    const revision = `${media ? `m${media.vid}.${epoch(media.changed)}-` : ''}f${String(a.drupal_internal__fid)}.${epoch(a.changed)}.${size}`;
    return { name: `../media/${String(file.id)}.${ext}`, alt, handle, revision, fileUuid: String(file.id), altRaw };
  };

  /**
   * One node resource as a member of a language (null: not a translation in it).
   * @param {Record<string, any>} node
   * @param {Map<string, Record<string, any>>} included
   * @param {Language} lang
   * @returns {Member | null}
   */
  const memberOf = (node, included, lang) => {
    if (!isRecord(node) || node.type !== 'node--article' || typeof node.id !== 'string' || !isUuid(node.id) || !isRecord(node.attributes)) throw new SourceFailure('SOURCE_UNAVAILABLE', 'Drupal returned an article resource in an unexpected form', { retryable: false });
    const a = node.attributes;
    if (a.langcode !== lang.langcode) return null; // no translation: JSON:API fell back to another language
    if (a.status !== true) return null;
    const vid = Number(a.drupal_internal__vid);
    const nid = Number(a.drupal_internal__nid);
    const image = leadImage(node, included, lang);
    const body = isRecord(a.field_body) && typeof a.field_body.value === 'string' ? { value: a.field_body.value, format: typeof a.field_body.format === 'string' ? a.field_body.format : null } : null;
    const revision = [`n${vid}.${epoch(a.changed)}`, image === null ? 'noimage' : 'error' in image ? 'imageerror' : image.revision].join('-');
    return { uuid: node.id, nid, vid, langcode: lang.langcode, title: clean(a.title), rawTitle: typeof a.title === 'string' ? a.title : '', created: String(a.created), changed: String(a.changed), alias: isRecord(a.path) && typeof a.path.alias === 'string' && a.path.alias !== '' ? a.path.alias : null, body, revision, image };
  };

  /**
   * One page of a language's published article listing.
   * @param {OperationContext} op
   * @param {Language} lang
   * @param {number} offset
   */
  const listPage = async (op, lang, offset) => {
    const query = new URLSearchParams({ 'filter[status]': '1', include: INCLUDE, sort: 'drupal_internal__nid', 'page[offset]': String(offset), 'page[limit]': String(PAGE_SIZE) });
    const doc = await document(op, `${apiBase(lang)}/node/article?${query}`, `the ${lang.langcode} article list`);
    if (!Array.isArray(doc.data)) throw new SourceFailure('SOURCE_UNAVAILABLE', `the ${lang.langcode} article list is not a JSON:API collection`, { retryable: false });
    const included = includedOf(doc);
    /** @type {Member[]} */
    const members = [];
    for (const node of doc.data) {
      const member = memberOf(node, included, lang);
      if (member) members.push(member);
    }
    const more = isRecord(doc.links) && isRecord(doc.links.next) && typeof doc.links.next.href === 'string';
    if (more && doc.data.length === 0) throw new SourceFailure('SOURCE_UNAVAILABLE', `the ${lang.langcode} article list announces a next page after an empty one`, { retryable: true });
    return { members, more, count: doc.data.length };
  };

  /** Every published member of a language (a fresh, complete listing). @param {OperationContext} op @param {Language} lang */
  const listAll = async (op, lang) => {
    /** @type {Member[]} */
    const all = [];
    for (let offset = 0; ; ) {
      checkOperation(op);
      const page = await listPage(op, lang, offset);
      all.push(...page.members);
      if (all.length > op.limits.maxItems) throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `more than ${op.limits.maxItems} ${lang.langcode} articles`, { retryable: false });
      if (!page.more) return all;
      offset += page.count;
    }
  };

  // ---------------------------------------------------------------- identity, paths, list

  const nativeIdOf = (/** @type {Member} */ m) => `${m.uuid}:${m.langcode}`;
  /** @param {string} nativeId @returns {{ kind: 'article', uuid: string, lang: Language } | { kind: 'list', lang: Language } | null} */
  const parseNativeId = (nativeId) => {
    const list = /^list:([a-z0-9-]+)$/.exec(nativeId);
    if (list) {
      const lang = languageOf(/** @type {string} */ (list[1]));
      return lang && settings.list ? { kind: 'list', lang } : null;
    }
    const article = /^([0-9a-f-]{36}):([a-z0-9-]+)$/.exec(nativeId);
    if (!article || !isUuid(/** @type {string} */ (article[1]))) return null;
    const lang = languageOf(/** @type {string} */ (article[2]));
    return lang ? { kind: 'article', uuid: /** @type {string} */ (article[1]), lang } : null;
  };

  /** The page path of a member, or the reason it has none. @param {Member} m @returns {{ ok: true, path: string } | { ok: false, message: string, fix: string }} */
  const pathOf = (m) => {
    const lang = /** @type {Language} */ (languageOf(m.langcode));
    const alias = m.alias ?? `/node/${m.nid}`;
    const full = pagePath(lang, alias);
    if (!PAGE_PATH.test(full) || full.length > 200) {
      const suggestion = alias.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9/]+/g, '-').replace(/\/+/g, '/').replace(/-+/g, '-').replace(/(^|\/)-|-($|\/)/g, '$1$2').replace(/\/$/, '');
      return { ok: false, message: `the URL alias ${JSON.stringify(alias)} is not a valid page path (${PAGE_PATH_RULE})`, fix: `Change the URL alias in Drupal, e.g. to ${suggestion || '/articles/…'}.` };
    }
    if (RESERVED.some((r) => full === r || full.startsWith(`${r}/`))) return { ok: false, message: `the URL alias ${JSON.stringify(alias)} uses a reserved route`, fix: 'Change the URL alias in Drupal.' };
    if (settings.list && full === listPathOf(lang)) return { ok: false, message: `the URL alias ${JSON.stringify(alias)} is the generated article list path`, fix: 'Change the URL alias in Drupal or the list path setting.' };
    return { ok: true, path: full };
  };

  /** Newest first (created, then nid). @param {Member[]} members */
  const newestFirst = (members) => [...members].sort((a, b) => (a.created === b.created ? b.nid - a.nid : a.created < b.created ? 1 : -1));

  /** @param {Language} lang @param {Member[]} members */
  const listRevision = (lang, members) => {
    const hash = createHash('sha256')
      .update(JSON.stringify([NORMALIZATION_VERSION, lang.listTitle, listPathOf(lang), lang.pathPrefix, newestFirst(members).map((m) => [m.uuid, m.revision, m.alias, m.title, m.created])]))
      .digest('hex')
      .slice(0, 16);
    return `list.${members.length}.${hash}`;
  };

  // ---------------------------------------------------------------- links

  /**
   * Rewrites a body link: internal Drupal links to page paths, external
   * links kept, everything else refused.
   * @param {{ href: string, entityType: string | null, entityUuid: string | null }} request
   * @param {Language} lang the article's language
   * @param {ScanState} scan
   * @returns {import('./convert-temporary.js').LinkTarget}
   */
  const resolveLink = (request, lang, scan) => {
    const { href } = request;
    const members = (/** @type {Language} */ l) => scan.members.get(l.langcode) ?? [];
    const unresolved = (/** @type {string} */ message) => /** @type {const} */ ({ ok: false, code: 'DRUPAL_LINK_UNRESOLVED', message });
    if (request.entityType === 'node' && request.entityUuid) {
      const target = members(lang).find((m) => m.uuid === request.entityUuid);
      if (!target) return unresolved(`the link to node ${request.entityUuid} points to content that is not a published ${lang.langcode} article of this source`);
      const path = pathOf(target);
      return path.ok ? { ok: true, url: path.path } : unresolved(`the link to node ${request.entityUuid} points to an article without a valid page path`);
    }
    if (href.startsWith('#')) return { ok: true, url: href };
    if (/^\/\//.test(href)) return { ok: false, code: 'DRUPAL_LINK_UNSUPPORTED', message: `the protocol-relative link ${JSON.stringify(href.slice(0, 80))} is not supported; write https://…` };
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href)?.[1]?.toLowerCase();
    /** @type {string} */
    let internal;
    if (scheme !== undefined) {
      if (scheme === 'mailto' || scheme === 'tel') return { ok: true, url: href };
      if (scheme !== 'http' && scheme !== 'https') return { ok: false, code: 'DRUPAL_LINK_UNSUPPORTED', message: `links with the ${scheme}: scheme are not supported` };
      /** @type {URL} */
      let url;
      try {
        url = new URL(href);
      } catch {
        return { ok: false, code: 'DRUPAL_LINK_UNSUPPORTED', message: `the link ${JSON.stringify(href.slice(0, 80))} is not a valid URL` };
      }
      const basePath = new URL(settings.baseUrl).pathname.replace(/\/+$/, '');
      if (url.origin !== origin || !(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))) return { ok: true, url: href };
      if (url.search !== '') return unresolved(`the link to ${url.pathname} on the Drupal site has a query string, which has no page equivalent`);
      internal = (url.pathname.slice(basePath.length) || '/') + url.hash;
    } else if (href.startsWith('/')) {
      internal = href;
    } else {
      return { ok: false, code: 'DRUPAL_LINK_UNSUPPORTED', message: `the relative link ${JSON.stringify(href.slice(0, 80))} is not supported; link to the article itself (Drupal's link dialog) or use an absolute address` };
    }
    const hashAt = internal.indexOf('#');
    const fragment = hashAt >= 0 ? internal.slice(hashAt) : '';
    let pathname = hashAt >= 0 ? internal.slice(0, hashAt) : internal;
    if (pathname.includes('?')) return unresolved(`the link to ${pathname.split('?')[0]} has a query string, which has no page equivalent`);
    try {
      pathname = decodeURI(pathname);
    } catch {
      return unresolved('a link has an invalid percent-encoding');
    }
    pathname = pathname.replace(/\/+$/, '') || '/';
    const first = pathname.split('/')[1] ?? '';
    const prefixed = settings.languages.find((l) => l.drupalPrefix !== '' && l.drupalPrefix === first);
    const target = prefixed ?? settings.languages.find((l) => l.drupalPrefix === '') ?? defaultLanguage;
    const rest = prefixed ? pathname.slice(first.length + 1) || '/' : pathname;
    if (rest === '/') return { ok: true, url: (target.pathPrefix ? `/${target.pathPrefix}` : '/') + fragment };
    if (rest === settings.listPath) {
      if (!settings.list) return unresolved(`the link to ${pathname} points to the article list, which this source does not generate`);
      return { ok: true, url: listPathOf(target) + fragment };
    }
    const node = /^\/node\/(\d{1,10})$/.exec(rest);
    const found = node ? members(target).find((m) => m.nid === Number(node[1])) : members(target).find((m) => (m.alias ?? `/node/${m.nid}`) === rest);
    if (!found) return unresolved(`the link to ${pathname} points to Drupal content that is not a published ${target.langcode} article of this source (only articles and the article list can be linked)`);
    const path = pathOf(found);
    return path.ok ? { ok: true, url: path.path + fragment } : unresolved(`the link to ${pathname} points to an article without a valid page path`);
  };

  // ---------------------------------------------------------------- Markdown documents

  /** Builds a document line by line with a location map. */
  const composer = () => {
    /** @type {string[]} */
    const lines = [];
    /** @type {Array<{ fromLine: number, toLine: number, origin: Origin }>} */
    const ranges = [];
    return {
      /** @param {string} text @param {Origin | null} origin */
      add(text, origin) {
        const from = lines.length + 1;
        lines.push(...text.split('\n'));
        if (origin) ranges.push({ fromLine: from, toLine: lines.length, origin });
      },
      blank() {
        lines.push('');
      },
      done() {
        return { markdown: new TextEncoder().encode(`${lines.join('\n')}\n`), locations: /** @type {const} */ ({ kind: 'ranges', ranges }) };
      },
    };
  };

  /** Front matter lines. @param {string} pageId @param {string} path @param {string} title @param {string | null} description @param {Language} lang */
  const frontMatter = (pageId, path, title, description, lang) =>
    ['---', `id: ${pageId}`, `path: ${path}`, `title: ${JSON.stringify(title)}`, ...(description ? [`description: ${JSON.stringify(description)}`] : []), `lang: ${lang.langcode}`, '---'].join('\n');

  /**
   * @param {string} nativeId
   * @param {SourceFailure} failure
   * @param {Origin | null} [origin]
   * @returns {PageResult}
   */
  const pageError = (nativeId, failure, origin = null) => ({
    kind: 'error',
    nativeId,
    diagnostic: diag(failure.code, 'error', 'readPage', nativeId, failure.message, { origin, fix: failure.fix, retryable: failure.retryable }),
    retryable: failure.retryable,
    retryAfterMs: failure.retryAfterMs,
  });

  /**
   * The article page of one member.
   * @param {OperationContext} op
   * @param {{ nativeId: string, pageId: string }} request
   * @param {Language} lang
   * @param {string} uuid
   * @param {ScanState} scan
   * @returns {Promise<PageResult>}
   */
  const readArticle = async (op, request, lang, uuid, scan) => {
    const { nativeId } = request;
    const url = `${apiBase(lang)}/node/article/${uuid}?${new URLSearchParams({ include: INCLUDE })}`;
    const what = `article ${uuid} (${lang.langcode})`;
    const doc = await maybeDocument(op, url, what);
    if (doc === null) return { kind: 'missing', nativeId, diagnostic: diag('SOURCE_ITEM_MISSING', 'warning', 'readPage', nativeId, `${what} no longer exists in Drupal`) };
    const member = memberOf(doc.data, includedOf(doc), lang);
    if (member === null) return { kind: 'missing', nativeId, diagnostic: diag('SOURCE_ITEM_MISSING', 'warning', 'readPage', nativeId, `${what} is no longer published in ${lang.langcode} (unpublished, or its translation was removed)`) };
    const docName = `node/${member.nid} (${lang.langcode})`;
    /** @param {string | null} field @param {string} element @returns {Origin} */
    const at = (field, element) => ({ kind: 'element', document: docName, tab: null, element, field });
    const path = pathOf(member);
    if (!path.ok) return pageError(nativeId, new SourceFailure('DRUPAL_PATH_INVALID', path.message, { fix: path.fix }), at('path', 'URL alias'));
    if (member.title === '') return pageError(nativeId, new SourceFailure('DRUPAL_TITLE_MISSING', 'the article has no title'), at('title', 'title'));
    if (member.image !== null && 'error' in member.image) return pageError(nativeId, new SourceFailure('DRUPAL_MEDIA_UNSUPPORTED', member.image.error), at('field_media_image', 'image'));
    const body = member.body ?? { value: '', format: 'basic_html' };
    if (body.value.trim() !== '' && body.format !== 'basic_html') {
      return pageError(nativeId, new SourceFailure('DRUPAL_FORMAT_UNSUPPORTED', `the body uses the text format ${JSON.stringify(body.format)}; only "basic_html" is supported`, { fix: 'Switch the body to the Basic HTML text format in Drupal.' }), at('field_body', 'body'));
    }
    const parsed = parseFragment(body.value);
    if (!parsed.ok) return pageError(nativeId, new SourceFailure(parsed.problem.code, `${parsed.problem.message} (body line ${parsed.problem.line}, column ${parsed.problem.column})`, { fix: 'Open the article in Drupal and save the body again with the editor, or correct the HTML source.' }), at('field_body', `body line ${parsed.problem.line}, column ${parsed.problem.column}`));

    // Embedded media: their current state, fetched now; checked again below and in readMedia.
    /** @type {Map<string, import('./convert-temporary.js').EmbedTarget & { handle?: string, fileUuid?: string, altRaw?: string | null }>} */
    const embeds = new Map();
    for (const key of collectEmbeds(parsed.children)) {
      checkOperation(op);
      if (key.kind === 'media') {
        const media = await maybeDocument(op, `${apiBase(lang)}/media/image/${key.uuid}?${new URLSearchParams({ include: 'field_media_image' })}`, `embedded media ${key.uuid}`);
        if (media === null || !isRecord(media.data)) {
          embeds.set(`media:${key.uuid}`, { ok: false, code: 'DRUPAL_MEDIA_UNSUPPORTED', message: `the embedded media item ${key.uuid} is not a readable image media item (deleted, unpublished or another media type)` });
          continue;
        }
        const image = imageOfMedia(media.data, includedOf(media), lang, null);
        embeds.set(`media:${key.uuid}`, 'error' in image ? { ok: false, code: 'DRUPAL_MEDIA_UNSUPPORTED', message: image.error } : { ok: true, name: image.name, alt: image.alt, handle: image.handle, fileUuid: image.fileUuid, altRaw: image.altRaw });
      } else {
        const file = await maybeDocument(op, `${apiBase(lang)}/file/file/${key.uuid}`, `embedded file ${key.uuid}`);
        if (file === null || !isRecord(file.data)) {
          embeds.set(`file:${key.uuid}`, { ok: false, code: 'DRUPAL_MEDIA_UNSUPPORTED', message: `the embedded image file ${key.uuid} does not exist or is not readable` });
          continue;
        }
        const image = imageOfFile(file.data, lang, '', null);
        embeds.set(`file:${key.uuid}`, 'error' in image ? { ok: false, code: 'DRUPAL_MEDIA_UNSUPPORTED', message: image.error } : { ok: true, name: image.name, alt: image.alt, handle: image.handle, fileUuid: image.fileUuid, altRaw: null });
      }
    }
    // Which file each embedded image of the body is, in the order the converter writes them (observed.files).
    /** @type {Array<{ fileUuid: string, name: string }>} */
    const embedded = [];
    const converted = toMarkdown(parsed.children, {
      embed: (key) => {
        const target = embeds.get(`${key.kind}:${key.uuid}`);
        if (target?.ok && target.fileUuid) embedded.push({ fileUuid: target.fileUuid, name: target.name });
        return target ?? { ok: false, code: 'DRUPAL_MEDIA_UNSUPPORTED', message: `the embedded ${key.kind} ${key.uuid} could not be read` };
      },
      link: (link) => resolveLink(link, lang, scan),
    });
    if (!converted.ok) {
      const [first, ...more] = converted.problems;
      const p = /** @type {Problem} */ (first);
      const others = more.length ? `; ${more.length} more: ${[...new Set(more.map((m) => m.element))].slice(0, 6).join(', ')}` : '';
      return pageError(nativeId, new SourceFailure(p.code, `${p.message} (body line ${p.line}, column ${p.column})${others}`, { fix: 'Change the article in Drupal so that it uses only the supported formatting (see the source plugin help), then sync again.' }), at('field_body', `${p.element} at body line ${p.line}, column ${p.column}`));
    }
    if (embeds.size > 0) {
      // A second read: the node and its lead image must still be the revision the embeds were read with.
      const again = await maybeDocument(op, url, what);
      const second = again === null ? null : memberOf(again.data, includedOf(again), lang);
      if (second === null || second.revision !== member.revision) return pageError(nativeId, new SourceFailure('SOURCE_CHANGED', `${what} changed while its embedded media were read`, { retryable: true, fix: 'Sync again.' }));
    }

    /** @type {MediaReference[]} */
    const media = [];
    const c = composer();
    c.add(frontMatter(request.pageId, path.path, member.title, summaryOf(parsed.children), lang), at(null, 'title, URL alias and language'));
    c.blank();
    c.add(`# ${escapeInline(member.title)}`, at('title', 'title'));
    if (member.image !== null && !('error' in member.image)) {
      c.blank();
      c.add(`![${escapeInline(member.image.alt)}](${destination(member.image.name)})`, at('field_media_image', 'image'));
      media.push({ name: member.image.name, handle: member.image.handle, origin: at('field_media_image', 'image') });
    }
    for (const block of converted.blocks) {
      c.blank();
      c.add(block.markdown, at('field_body', `${block.element} at body line ${block.line}, column ${block.column}`));
    }
    for (const [key, target] of embeds) {
      if (target.ok && target.handle && !media.some((m) => m.name === target.name)) media.push({ name: target.name, handle: target.handle, origin: at('field_body', `embedded ${key.split(':')[0]} ${key.split(':')[1]}`) });
    }
    const { markdown, locations } = c.done();
    /** @type {Array<{ fileUuid: string, altRaw: string | null }>} */
    const used = [];
    if (member.image !== null && !('error' in member.image)) used.push(member.image);
    for (const target of embeds.values()) if (target.ok && target.fileUuid) used.push({ fileUuid: target.fileUuid, altRaw: target.altRaw ?? null });
    // observed.files: [role, file uuid, name] per distinct image of the document, in document order
    // (the lead image first, then the body's embeds): binds every stored file to the Drupal file.
    /** @type {Array<[string, string, string]>} */
    const files = [];
    const names = new Set();
    const addFile = (/** @type {string} */ role, /** @type {string} */ fileUuid, /** @type {string} */ name) => {
      if (names.has(name)) return;
      names.add(name);
      files.push([role, fileUuid, name]);
    };
    if (member.image !== null && !('error' in member.image)) addFile('lead', member.image.fileUuid, member.image.name);
    for (const e of embedded) addFile('embedded', e.fileUuid, e.name);
    return {
      kind: 'ready',
      nativeId,
      pageId: request.pageId,
      revision: member.revision,
      observed: { ...articleObserved(member, used), files: JSON.stringify(files) },
      normalizationVersion: NORMALIZATION_VERSION,
      fetchedAt: new Date().toISOString(),
      document: `${lang.langcode}/node-${member.nid}.md`,
      markdown,
      locations,
      media,
      diagnostics: converted.warnings.slice(0, 100).map((w) => diag(w.code, 'warning', 'readPage', nativeId, `${w.message} (body line ${w.line}, column ${w.column})`, { origin: at('field_body', `${w.element} at body line ${w.line}, column ${w.column}`) })),
    };
  };

  /**
   * The generated article list page of a language (L1).
   * @param {OperationContext} op
   * @param {{ nativeId: string, pageId: string }} request
   * @param {Language} lang
   * @returns {Promise<PageResult>}
   */
  const readList = async (op, request, lang) => {
    const members = newestFirst(await listAll(op, lang));
    const docName = `article list (${lang.langcode})`;
    /** @param {string} element @param {string | null} [field] @returns {Origin} */
    const at = (element, field = null) => ({ kind: 'element', document: docName, tab: null, element, field });
    if (members.length === 0) return { kind: 'missing', nativeId: request.nativeId, diagnostic: diag('SOURCE_ITEM_MISSING', 'warning', 'readPage', request.nativeId, `there are no published ${lang.langcode} articles, so there is no list page`) };
    /** @type {MediaReference[]} */
    const media = [];
    const c = composer();
    c.add(frontMatter(request.pageId, listPathOf(lang), lang.listTitle, null, lang), at('list settings'));
    c.blank();
    c.add(`# ${escapeInline(lang.listTitle)}`, at('list title'));
    for (const m of members) {
      const path = pathOf(m);
      if (!path.ok || m.title === '') continue; // that article's own page reports why
      const where = at(`node/${m.nid} (${lang.langcode})`, 'title');
      c.blank();
      c.add(`## [${escapeInline(m.title)}](${destination(path.path)})`, where);
      if (m.image !== null && !('error' in m.image)) {
        c.blank();
        c.add(`![${escapeInline(m.image.alt)}](${destination(m.image.name)})`, at(`node/${m.nid} (${lang.langcode})`, 'field_media_image'));
        const image = m.image;
        if (!media.some((x) => x.name === image.name)) media.push({ name: image.name, handle: image.handle, origin: at(`node/${m.nid} (${lang.langcode})`, 'field_media_image') });
      }
      const parsed = m.body && m.body.format === 'basic_html' ? parseFragment(m.body.value) : null;
      const summary = parsed && parsed.ok ? summaryOf(parsed.children) : null;
      if (summary) {
        c.blank();
        c.add(escapeLineStart(escapeInline(summary)), at(`node/${m.nid} (${lang.langcode})`, 'field_body'));
      }
    }
    const { markdown, locations } = c.done();
    return {
      kind: 'ready',
      nativeId: request.nativeId,
      pageId: request.pageId,
      revision: listRevision(lang, members),
      observed: listObserved(members),
      normalizationVersion: NORMALIZATION_VERSION,
      fetchedAt: new Date().toISOString(),
      document: `${lang.langcode}/list.md`,
      markdown,
      locations,
      media,
      diagnostics: [],
    };
  };

  // ---------------------------------------------------------------- operations

  return {
    async checkConnection(op) {
      const target = `${settings.baseUrl} (article; ${settings.languages.map((l) => l.langcode).join(', ')})`;
      try {
        usable();
        for (const lang of settings.languages) {
          const query = new URLSearchParams({ 'filter[status]': '1', 'page[limit]': '1', 'fields[node--article]': 'title,langcode' });
          const doc = await document(op, `${apiBase(lang)}/node/article?${query}`, `the ${lang.langcode} article list`);
          if (!Array.isArray(doc.data)) throw new SourceFailure('SOURCE_UNAVAILABLE', `the ${lang.langcode} article list is not a JSON:API collection`);
        }
        return { ok: true, target, revision: null, binding, diagnostics: [] };
      } catch (error) {
        const failure = asFailure(error);
        return { ok: false, target, revision: null, binding, diagnostics: [diag(failure.code, 'error', 'checkConnection', null, failure.message, { fix: failure.fix, retryable: failure.retryable })] };
      }
    },

    async beginScan(scope, op) {
      usable();
      checkOperation(op);
      const scanId = randomUUID();
      scans.set(scanId, { scope, members: new Map(), complete: false });
      return { scanId, consistency: 'observed-current', revision: null, binding };
    },

    async listItems(scanId, cursor, op) {
      usable();
      const scan = scans.get(scanId);
      if (!scan) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown scan');
      /** @type {{ l: number, o: number }} */
      let position = { l: 0, o: 0 };
      if (cursor !== null) {
        /** @type {unknown} */
        let parsed = null;
        try {
          parsed = JSON.parse(cursor);
        } catch {
          // reported below
        }
        if (!isRecord(parsed) || !Number.isSafeInteger(parsed.l) || !Number.isSafeInteger(parsed.o)) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'invalid cursor');
        position = { l: Number(parsed.l), o: Number(parsed.o) };
      }
      const lang = settings.languages[position.l];
      if (!lang) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'invalid cursor');
      if (position.o === 0) scan.members.set(lang.langcode, []);
      const page = await listPage(op, lang, position.o);
      const known = /** @type {Member[]} */ (scan.members.get(lang.langcode));
      for (const m of page.members) {
        if (known.some((k) => k.uuid === m.uuid)) throw new SourceFailure('SOURCE_CHANGED', `the ${lang.langcode} article list changed while it was read (an article appeared twice)`, { retryable: true });
        known.push(m);
      }
      const wanted = (/** @type {string} */ id) => scan.scope.kind === 'all' || scan.scope.nativeIds.includes(id);
      const items = page.members.filter((m) => wanted(nativeIdOf(m))).map((m) => ({ nativeId: nativeIdOf(m), revision: m.revision, title: m.title }));
      if (page.more) return { items, next: JSON.stringify({ l: position.l, o: position.o + page.count }), complete: false };
      if (position.l + 1 < settings.languages.length) return { items, next: JSON.stringify({ l: position.l + 1, o: 0 }), complete: false };
      // Every language listed: the generated list pages (one per language with articles).
      scan.complete = true;
      if (settings.list) {
        for (const l of settings.languages) {
          const members = scan.members.get(l.langcode) ?? [];
          const id = `list:${l.langcode}`;
          if (members.length > 0 && wanted(id)) items.push({ nativeId: id, revision: listRevision(l, members), title: l.listTitle });
        }
      }
      return { items, next: null, complete: true };
    },

    async readPage(request, op) {
      try {
        usable();
        const scan = scans.get(request.scanId);
        if (!scan || !scan.complete) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'readPage before the scan was listed completely');
        const parsed = parseNativeId(request.nativeId);
        if (!parsed) return { kind: 'missing', nativeId: request.nativeId, diagnostic: diag('SOURCE_ITEM_MISSING', 'warning', 'readPage', request.nativeId, 'the item is not part of this source\'s configuration any more') };
        return parsed.kind === 'list' ? await readList(op, request, parsed.lang) : await readArticle(op, request, parsed.lang, parsed.uuid, scan);
      } catch (error) {
        return pageError(request.nativeId, asFailure(error));
      }
    },

    async readMedia(request, op) {
      /** @param {SourceFailure} failure @returns {MediaResult} */
      const mediaError = (failure) => ({ kind: 'error', diagnostic: diag(failure.code, 'error', 'readMedia', request.nativeId, failure.message, { fix: failure.fix, retryable: failure.retryable }), retryable: failure.retryable, retryAfterMs: failure.retryAfterMs });
      try {
        usable();
        /** @type {unknown} */
        let h;
        try {
          h = JSON.parse(request.handle);
        } catch {
          h = null;
        }
        if (!isRecord(h) || typeof h.f !== 'string' || !isUuid(h.f) || typeof h.l !== 'string' || (h.m !== null && (typeof h.m !== 'string' || !isUuid(h.m)))) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown media handle');
        const lang = languageOf(h.l);
        if (!lang) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown media handle');
        const changed = (/** @type {string} */ what) => new SourceFailure('SOURCE_CHANGED', `${what} changed after the page was read; the page is not paired with other media`, { retryable: true, fix: 'Sync again.' });
        const handle = h;
        // The media item and file entity must be exactly in the state the page was read with —
        // checked BEFORE and again AFTER the bytes are read (a save during the download is caught).
        const verify = async (/** @type {string} */ when) => {
          if (typeof handle.m === 'string') {
            const media = await maybeDocument(op, `${apiBase(lang)}/media/image/${handle.m}`, `media ${handle.m}`);
            if (media === null || !isRecord(media.data)) throw changed(`media item ${handle.m} (removed ${when})`);
            const a = media.data.attributes ?? {};
            const fileRef = media.data.relationships?.field_media_image?.data;
            if (Number(a.drupal_internal__vid) !== handle.mv || String(a.changed) !== handle.mc || !isRecord(fileRef) || fileRef.id !== handle.f) throw changed(`media item ${handle.m} (${when})`);
          }
          const file = await maybeDocument(op, `${apiBase(lang)}/file/file/${handle.f}`, `file ${handle.f}`);
          if (file === null || !isRecord(file.data)) throw changed(`image file ${handle.f} (removed ${when})`);
          const attributes = file.data.attributes ?? {};
          if (String(attributes.changed) !== handle.fc || Number(attributes.filesize) !== handle.fs || String(attributes.filemime).toLowerCase() !== handle.ft) throw changed(`image file ${handle.f} (${when})`);
          return /** @type {Record<string, any>} */ (attributes);
        };
        const fa = await verify('before the download');
        const relative = isRecord(fa.uri) && typeof fa.uri.url === 'string' ? fa.uri.url : null;
        if (relative === null) throw new SourceFailure('DRUPAL_MEDIA_UNSUPPORTED', `image file ${h.f} has no download address`);
        /** @type {URL} */
        let url;
        try {
          url = new URL(relative, origin);
        } catch {
          throw new SourceFailure('DRUPAL_MEDIA_UNSUPPORTED', `image file ${h.f} has an invalid download address`);
        }
        if (url.origin !== origin) throw new SourceFailure('DRUPAL_MEDIA_UNSUPPORTED', `image file ${h.f} is served from another host (${url.protocol}//${url.host}); only files on the Drupal site itself are read`);
        const response = await get(op, url.href, { ...headers, accept: '*/*' }, `image file ${h.f}`);
        if (response.status === 404) {
          discard(response);
          throw changed(`image file ${h.f} (its bytes are gone)`);
        }
        if (response.status !== 200) {
          discard(response);
          throw failureOf(response, `image file ${h.f}`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength !== h.fs) throw changed(`image file ${h.f} (its size is ${bytes.byteLength} bytes, Drupal records ${String(h.fs)})`);
        await verify('during the download');
        return { kind: 'ready', bytes, mediaType: /** @type {string} */ (h.ft), revision: `f${String(fa.drupal_internal__fid)}.${epoch(fa.changed)}.${bytes.byteLength}` };
      } catch (error) {
        return mediaError(asFailure(error));
      }
    },

    async close() {
      closed = true;
      scans.clear();
    },
  };
}
