// readPage and readMedia of a Google Docs document in a google-drive-markdown scan (`docs: read`).
// Observed-current, like the google-docs connector: Google has no API for a document's content at a past
// revision, so the document is read as it is now and checked against the Drive `version` it was listed with,
// before and after its JSON and every image were acquired; any difference is SOURCE_CHANGED (never newer
// content under an older revision). Pending suggestions are never read (PREVIEW_WITHOUT_SUGGESTIONS).
//
// Images inserted in the document are part of it: downloaded once while the page is read, kept in the scan
// and served by readMedia unchanged. They are named by their content (`doc-media/<sha-256>.<ext>` beside the
// document), so equal images are one file however often the documents of a folder use them.
import { createHash } from 'node:crypto';

import { inlineImage, referencedInlineObjects } from '@foliwake/google-docs/convert';
import { DOC_MIME } from '@foliwake/google-docs/drive';
import { SourceFailure, isRecord } from '@foliwake/google-docs/http';
import { fetchImage } from '@foliwake/google-docs/media';
import { containsTemporaryAccessUrl } from '@foliwake/google-docs/urls';

import { GOOGLE_DRIVE_MARKDOWN_NORMALIZATION } from '../policy.js';
import { convertDoc } from './doc-convert.js';
import * as docErrors from './doc-errors.js';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('foliwake/plugin-api').PageResult} PageResult
 * @typedef {import('foliwake/plugin-api').MediaResult} MediaResult
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('../plugin.js').Session} Session
 * @typedef {import('../discovery.js').Scan} Scan
 * @typedef {import('../read-markdown.js').PageItem} PageItem
 * @typedef {Parameters<import('foliwake/plugin-api').SourceSession['readPage']>[0]} PageRequest
 *
 * @typedef {object} DocMedia  An image of a document, as readMedia serves it.
 * @property {Uint8Array} bytes
 * @property {string} mediaType
 * @property {string | null} revision
 * @property {Set<string>} nativeIds  the documents of this scan that use it
 *
 * @typedef {{ objectId: string, name: string, handle: string, bytes: Uint8Array, mediaType: string }} Acquired
 * @typedef {{ doc?: { id: string } | null, nativeId: string, path: string }} ImageItem  what naming an image needs
 */

const DOCS_DOCUMENTS = 'https://docs.googleapis.com/v1/documents';
const FILE_FIELDS = 'id,mimeType,version,trashed';
const MEDIA_FOLDER = 'doc-media';
const HANDLE_PREFIX = 'doc-media:';
const MAX_WARNINGS = 100;
/** Images of one document downloaded at once (pages are read DOWNLOADS_AT_ONCE at a time by the engine). */
const IMAGES_AT_ONCE = 4;

/** Whether a media handle names an image of a document (not a file of the folder). @param {string} handle */
export const isDocMediaHandle = (handle) => handle.startsWith(HANDLE_PREFIX);

/**
 * The page of a listed document, or this page's error.
 * @param {Session} session
 * @param {Scan} scan
 * @param {PageItem} item
 * @param {PageRequest} request
 * @param {OperationContext} op
 * @returns {Promise<PageResult>}
 */
export async function readDocPage(session, scan, item, request, op) {
  try {
    const read = await readDocument(session, item, request, op);
    return readyPage(session, scan, item, request, read, op.limits);
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    const origin = error.origin ?? docOrigin(item);
    const { code, message, fix, retryable } = error;
    const diagnostic = session.safe.diagnostic({
      code,
      operation: 'readPage',
      nativeId: request.nativeId,
      message,
      fix,
      retryable,
      origin,
    });
    return {
      kind: 'error',
      nativeId: request.nativeId,
      diagnostic,
      retryable,
      retryAfterMs: error.retryAfterMs ?? null,
    };
  }
}

/** @param {{ doc?: { id: string } | null, nativeId: string }} item @returns {Origin} */
export const docOrigin = (item) => ({
  kind: 'element',
  document: item.doc?.id ?? item.nativeId,
  tab: null,
  element: 'document',
  field: null,
});

/**
 * The document's tab and images, read between two checks of its Drive version.
 * @param {Session} session @param {PageItem} item @param {PageRequest} request @param {OperationContext} op
 */
async function readDocument(session, item, request, op) {
  const id = /** @type {NonNullable<PageItem['doc']>} */ (item.doc).id;
  await checkVersion(session, item, request.expectedRevision, op);
  const url = `${DOCS_DOCUMENTS}/${encodeURIComponent(id)}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`;
  const doc = await session.drive.getJson(op, url, 'Google Docs document', { allow404: true });
  if (doc === null) throw docErrors.docGone(item.label);
  if (!isRecord(doc) || doc.documentId !== id) throw docErrors.docAnsweredForOther(item.label);
  const { tab, tabId } = singleTab(item, doc);
  const images = await acquireImages(item, tab, tabId, op);
  await checkVersion(session, item, request.expectedRevision, op, true);
  return { id, tab, tabId, images, doc };
}

/**
 * Throws unless Drive still shows the document at the version it was listed with.
 * @param {Session} session @param {PageItem} item @param {string | null} expected @param {OperationContext} op
 */
async function checkVersion({ drive }, item, expected, op, after = false) {
  const id = /** @type {NonNullable<PageItem['doc']>} */ (item.doc).id;
  const file = await drive.getFile(op, id, FILE_FIELDS, 'Google Docs document metadata');
  if (file === null || file.trashed === true) throw docErrors.docGone(item.label);
  const version = typeof file.version === 'string' ? `version:${file.version}` : null;
  if (version === expected && expected === item.revision) return;
  if (after) throw docErrors.docChangedWhileRead(item.label);
  throw docErrors.docChanged(item.label, expected, version);
}

/**
 * The one tab of the document (several tabs: an error; a document without tabs is its own tab).
 * @param {Pick<PageItem, 'label'>} item @param {Record<string, any>} doc
 */
export function singleTab(item, doc) {
  const tabs = Array.isArray(doc.tabs) ? doc.tabs : [];
  const count = tabs.length + tabs.reduce((n, t) => n + (Array.isArray(t?.childTabs) ? t.childTabs.length : 0), 0);
  if (count > 1) throw docErrors.docTabs(item.label, count);
  if (count === 0) return { tab: isRecord(doc.body) ? doc : {}, tabId: null };
  const [only] = tabs;
  const tabId = typeof only?.tabProperties?.tabId === 'string' ? only.tabProperties.tabId : null;
  if (!isRecord(only?.documentTab)) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', `${item.label}: Google Docs returned a tab without content`, {
      retryable: true,
    });
  }
  return { tab: only.documentTab, tabId };
}

/**
 * Every image the tab shows, downloaded now (its contentUri lives about 30 minutes) and named by its content.
 * At most IMAGES_AT_ONCE downloads run at a time (each is a round trip or two to Google, and a lesson has a dozen
 * images); the result keeps the document's order, and a failure is the one of the first image that failed, in
 * that order, whichever finished first. An object that is not a usable image is left to the converter, which
 * reports it where it is.
 * @param {ImageItem} item @param {any} tab @param {string | null} tabId @param {OperationContext} op
 * @returns {Promise<Acquired[]>}
 */
export async function acquireImages(item, tab, tabId, op) {
  const objectIds = referencedInlineObjects(tab).filter((objectId) => inlineImage(tab, objectId).ok);
  const settled = await inOrder(objectIds, IMAGES_AT_ONCE, (objectId) => acquireImage(item, tab, tabId, objectId, op));
  const failed = settled.find((result) => result?.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return settled.map((result) => /** @type {PromiseFulfilledResult<Acquired>} */ (result).value);
}

/**
 * One image of the tab, downloaded and named by its content.
 * @param {ImageItem} item @param {any} tab @param {string | null} tabId @param {string} objectId
 * @param {OperationContext} op
 * @returns {Promise<Acquired>}
 */
async function acquireImage(item, tab, tabId, objectId, op) {
  const image = /** @type {{ ok: true, contentUri: string }} */ (inlineImage(tab, objectId));
  const fetched = await fetchImage(op, image.contentUri).catch((error) => {
    const element = `inline object ${objectId}`;
    if (error instanceof SourceFailure && error.origin === null) {
      error.origin = { kind: 'element', document: item.doc?.id ?? item.nativeId, tab: tabId, element, field: null };
    }
    throw error;
  });
  const digest = createHash('sha256').update(fetched.bytes).digest('hex').slice(0, 32);
  const name = `${MEDIA_FOLDER}/${digest}.${fetched.extension}`;
  return { objectId, name, handle: `${HANDLE_PREFIX}${mediaPath(item.path, name)}`, ...fetched };
}

/**
 * `run` over `items`, at most `limit` at a time; the outcomes in the order of `items`. After a failure no
 * further item is started (items start in order, so none before a failed one is left out); the slots of
 * items never started stay empty.
 * @template T, R
 * @param {readonly T[]} items @param {number} limit @param {(item: T) => Promise<R>} run
 * @returns {Promise<Array<PromiseSettledResult<R> | undefined>>}
 */
async function inOrder(items, limit, run) {
  /** @type {Array<PromiseSettledResult<R> | undefined>} */
  const settled = new Array(items.length);
  let cursor = 0;
  let failed = false;
  const worker = async () => {
    for (let index = cursor++; index < items.length && !failed; index = cursor++) {
      const item = /** @type {T} */ (items[index]);
      settled[index] = await run(item).then(
        (value) => ({ status: /** @type {const} */ ('fulfilled'), value }),
        (reason) => {
          failed = true;
          return { status: /** @type {const} */ ('rejected'), reason };
        },
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return settled;
}

/** The folder-relative path of a media name beside `document`. @param {string} document @param {string} name */
const mediaPath = (document, name) => {
  const slash = document.lastIndexOf('/');
  return slash < 0 ? name : `${document.slice(0, slash)}/${name}`;
};

/**
 * The converted page, after the checks every page passes (size, credentials, temporary URLs); its images are
 * kept in the scan for readMedia.
 * @param {Session} session @param {Scan} scan @param {PageItem} item @param {PageRequest} request
 * @param {Awaited<ReturnType<typeof readDocument>>} read
 * @param {{ maxPageBytes: number }} limits
 * @returns {PageResult}
 */
function readyPage(session, scan, item, request, read, limits) {
  const images = new Map(read.images.map((a) => [a.objectId, { name: a.name }]));
  const { converted, markdown, warnings } = checkedConversion(session, item, request, read, images, limits);
  const media = keepMedia(scan, request.nativeId, item, read.images, converted.imageOrigins);
  const observed = { drive_file: read.id, drive_revision: item.revision, drive_mime: DOC_MIME };
  const ranges = { kind: /** @type {const} */ ('ranges'), ranges: converted.ranges };
  return {
    kind: 'ready',
    nativeId: request.nativeId,
    pageId: request.pageId,
    revision: item.revision,
    normalizationVersion: GOOGLE_DRIVE_MARKDOWN_NORMALIZATION,
    fetchedAt: new Date().toISOString(),
    document: item.path,
    markdown,
    locations: ranges,
    media,
    diagnostics: warnings,
    observed,
  };
}

/**
 * The document's tab converted to Markdown, after the checks every page passes (conversion errors, size,
 * credentials, temporary URLs); throws the first that fails. Shared with the author's view (doc-item.js).
 * @param {Pick<Session, 'safe'>} session @param {{ doc?: { shown?: string } | null, path: string, label: string }} item
 * @param {Pick<PageRequest, 'nativeId' | 'blocks' | 'authoringDefault' | 'siteHosts'>} request
 * @param {{ id: string, tabId: string | null, tab: any }} read
 * @param {ReadonlyMap<string, { name: string }>} images inline object ID → the media name of its image
 * @param {{ maxPageBytes: number }} limits
 */
export function checkedConversion(session, item, request, read, images, limits) {
  const { safe } = session;
  const fallbackTitle = (item.doc?.shown ?? item.path).split('/').pop() ?? '';
  const input = {
    documentId: read.id,
    tabId: read.tabId,
    tab: read.tab,
    fallbackTitle,
    images,
    blocks: request.blocks ?? null,
    authoringDefault: request.authoringDefault ?? null,
    siteHosts: request.siteHosts ?? [],
  };
  const converted = convertDoc(input);
  const [first] = converted.errors;
  if (first) {
    const message = docErrors.docConversion(item.label, first.message, converted.errors.length - 1);
    throw new SourceFailure(first.code, message, { fix: first.fix, origin: first.origin });
  }
  const markdown = new TextEncoder().encode(converted.markdown);
  if (markdown.byteLength > limits.maxPageBytes) {
    throw docErrors.docTooLarge(item.label, markdown.byteLength, limits.maxPageBytes);
  }
  if (safe.markdownLeaks(converted.markdown)) throw docErrors.docCredential(item.label);
  if (containsTemporaryAccessUrl(converted.markdown)) throw docErrors.docTemporaryUrl(item.label);
  const warnings = converted.warnings
    .slice(0, MAX_WARNINGS)
    .map((w) => safe.diagnostic({ ...w, severity: 'warning', operation: 'readPage', nativeId: request.nativeId }));
  return { converted, markdown, warnings };
}

/**
 * The page's media references (one per distinct image), with the bytes kept in the scan.
 * @param {Scan} scan @param {string} nativeId @param {PageItem} item @param {Acquired[]} acquired
 * @param {Map<string, Origin>} origins inline object ID → where the document shows it first
 */
function keepMedia(scan, nativeId, item, acquired, origins) {
  /** @type {Map<string, import('foliwake/plugin-api').MediaReference>} */
  const references = new Map();
  for (const image of acquired) {
    const kept = scan.docMedia.get(image.handle) ?? {
      bytes: image.bytes,
      mediaType: image.mediaType,
      revision: item.revision,
      nativeIds: new Set(),
    };
    kept.nativeIds.add(nativeId);
    scan.docMedia.set(image.handle, kept);
    const origin = origins.get(image.objectId) ?? docOrigin(item);
    if (!references.has(image.name))
      references.set(image.name, { name: image.name, handle: image.handle, origin, fingerprint: null });
  }
  return [...references.values()];
}

/**
 * An image of a document read in this scan, unchanged; only for a document that uses it.
 * @param {Session} session @param {Scan} scan
 * @param {{ nativeId: string, handle: string }} request @param {OperationContext} op
 * @returns {MediaResult}
 */
export function readDocMedia({ safe }, scan, request, op) {
  const kept = scan.docMedia.get(request.handle);
  /** @param {string} code @param {string} message @param {boolean} retryable */
  const fail = (code, message, retryable = false) => ({
    kind: /** @type {const} */ ('error'),
    diagnostic: safe.diagnostic({ code, operation: 'readMedia', nativeId: request.nativeId, message, retryable }),
    retryable,
    retryAfterMs: null,
  });
  if (op.signal.aborted) return fail('SOURCE_CANCELLED', 'the operation was cancelled', true);
  if (!kept || !kept.nativeIds.has(request.nativeId)) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
  if (kept.bytes.byteLength > op.limits.maxMediaBytes) {
    return fail(
      'SOURCE_LIMIT_EXCEEDED',
      `an image of the document has ${kept.bytes.byteLength} bytes (limit ${op.limits.maxMediaBytes})`,
    );
  }
  return { kind: 'ready', bytes: new Uint8Array(kept.bytes), mediaType: kept.mediaType, revision: kept.revision };
}
