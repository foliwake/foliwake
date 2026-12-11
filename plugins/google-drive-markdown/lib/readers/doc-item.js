// readItem and openMedia of a google-drive-markdown session (`docs: read`): ONE Google Docs document read by
// its file ID for an author's view, without a scan and without listing the folder (foliwake/plugin-api).
//
// The document must be part of the source: a Google Docs document whose parent chain reaches the root folder
// (doc-folders.js), under names a listing would read. Anything else is `missing`, so the server never becomes
// a reader of every document shared with its Google account. Like readPage, the tab is read between two
// checks of the Drive version (a change in between is SOURCE_CHANGED), pending suggestions are not read, and
// the Markdown passes the same checks (conversion errors, size, credentials, temporary URLs).
//
// Images are NOT downloaded: each is named by a handle (view-media.js) that openMedia resolves while the
// contentUri behind it is still valid, through the same fetchImage (allowed hosts, image types, sniffed bytes,
// size limit).
//
// `unchanged` is decided by the Docs revisionId, not by the Drive version: Drive's `version` and `modifiedTime`
// of a Google Doc lag behind edits by minutes, while the revisionId changes with every edit at once. A ready
// page carries `viewRevision` (`docs:<revisionId>`), taken from the same documents.get response whose content
// was converted, so an edit made during the read cannot be recorded as read; its image handles are bound to it
// too (without it, to each image's contentUri), so an image replaced in an edit gets a new address. The answer is `unchanged` after files.get and one
// documents.get with the `revisionId` field mask only when both marks still hold: the Drive version is
// `knownRevision` (a move or rename changes it, and with it the document's path or membership) and the
// revisionId is `knownViewRevision` (any content edit changes it at once). The 30 s settle rule on Drive's
// modifiedTime is gone: the revisionId comes from the converted response itself, so a read can never be
// recorded as newer than its content. The id is opaque, per reader and valid for about a day; Google gives it
// only to a reader with edit access. A new id for the same content, or none at all, only costs a full read.
//
// statItem (authors.locate) is that one files.get alone, for any file of the snapshot: its revision written as
// a listing writes it (tree.js entryOf) and whether readItem can show it (a Google Docs document read here).
import { inlineImage, referencedInlineObjects } from '@foliwake/google-docs/convert';
import { DOC_MIME } from '@foliwake/google-docs/drive';
import { SourceFailure, checkOperation, isRecord } from '@foliwake/google-docs/http';
import { fetchImage } from '@foliwake/google-docs/media';
import { inlineImageSize, rememberViewImage, viewHandle, viewImageUri } from '@foliwake/google-docs/view-media';

import { GOOGLE_DRIVE_MARKDOWN_NORMALIZATION } from '../policy.js';
import { listedFields } from '../settle.js';
import { documentPath } from './doc-folders.js';
import { checkedConversion } from './doc-page.js';
import * as docErrors from './doc-errors.js';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('foliwake/plugin-api').ReadItemRequest} ReadItemRequest
 * @typedef {import('foliwake/plugin-api').ItemResult} ItemResult
 * @typedef {import('foliwake/plugin-api').OpenMediaRequest} OpenMediaRequest
 * @typedef {import('foliwake/plugin-api').MediaResult} MediaResult
 * @typedef {import('foliwake/plugin-api').ItemStat} ItemStat
 * @typedef {Extract<ItemResult, { kind: 'missing' | 'error' }>} ItemProblem
 * @typedef {import('../plugin.js').Session} Session
 * @typedef {{ id: string, label: string, revision: string, path: string, shown: string }} Located
 */

const DOCS_DOCUMENTS = 'https://docs.googleapis.com/v1/documents';
const FILE_FIELDS = 'id,name,mimeType,version,trashed,parents';
const STAT_FIELDS = 'id,mimeType,version,md5Checksum,trashed';
const MEDIA_FOLDER = 'doc-media';
const VIEW_REVISION_PREFIX = 'docs:';
// The type of a deferred image is known only once it is fetched; its name needs an image extension for the
// content checks, so it is `.png` whatever it is. openMedia serves it with the type its bytes show.
const VIEW_EXTENSION = 'png';

/**
 * The page of one document of the source, its images deferred; `unchanged` at `knownViewRevision`.
 * @param {Session} session @param {ReadItemRequest} request @param {OperationContext} op
 * @returns {Promise<ItemResult>}
 */
export async function readDocItem(session, request, op) {
  const { nativeId } = request;
  try {
    checkOperation(op);
    if (session.settings.docs !== 'read')
      return missing(session, nativeId, 'this source does not read Google Docs documents');
    const file = await session.drive.getFile(op, nativeId, FILE_FIELDS, 'Google Docs document metadata');
    if (file === null || file.trashed === true || file.mimeType !== DOC_MIME) {
      return missing(session, nativeId, 'there is no Google Docs document with this ID in the source folder');
    }
    const revision = typeof file.version === 'string' ? `version:${file.version}` : null;
    if (revision === null) throw docErrors.docWithoutVersion(`Google Docs document ${nativeId}`);
    if (request.knownRevision === revision && (await stillAtKnownView(session, op, request))) {
      return { kind: 'unchanged', nativeId, revision };
    }
    const parents = Array.isArray(file.parents) ? file.parents : [];
    const where = await documentPath(session, op, { name: String(file.name ?? ''), parents });
    if (where === null) return missing(session, nativeId, 'the document is not in the source folder');
    const label = `Google Docs document ${session.safe.shownPath(where.shown, nativeId)} (file id ${nativeId})`;
    return await readLocated(session, request, op, { id: nativeId, label, revision, ...where });
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    return failed(session, nativeId, error);
  }
}

/**
 * Whether the document is still at the Docs revision of the kept view: one documents.get of the
 * `revisionId` field alone. No known view revision, or no revisionId now: not provably unchanged.
 * @param {Session} session @param {OperationContext} op @param {ReadItemRequest} request
 */
async function stillAtKnownView(session, op, request) {
  const known = request.knownViewRevision;
  if (typeof known !== 'string' || !known.startsWith(VIEW_REVISION_PREFIX)) return false;
  const url = `${DOCS_DOCUMENTS}/${encodeURIComponent(request.nativeId)}?fields=revisionId`;
  const json = await session.drive.getJson(op, url, 'Google Docs document revision', { allow404: true });
  return viewRevisionOf(json) === known;
}

/**
 * The view revision of a documents.get answer (`docs:<revisionId>`), or null without a revisionId.
 * @param {unknown} json
 * @returns {string | null}
 */
function viewRevisionOf(json) {
  if (!isRecord(json)) return null;
  const { revisionId } = json;
  if (typeof revisionId !== 'string' || revisionId === '') return null;
  return `${VIEW_REVISION_PREFIX}${revisionId}`;
}

/**
 * The file's revision now and whether readItem can show it, after one files.get.
 * @param {Session} session @param {{ nativeId: string }} request @param {OperationContext} op
 * @returns {Promise<ItemStat>}
 */
export async function statDocItem(session, request, op) {
  const { nativeId } = request;
  try {
    checkOperation(op);
    const file = await session.drive.getFile(op, nativeId, STAT_FIELDS, 'Drive file metadata');
    if (file === null || file.trashed === true) return missing(session, nativeId, 'the file is gone or in the trash');
    const document = file.mimeType === DOC_MIME;
    const viewable = document && session.settings.docs === 'read';
    return { kind: 'current', nativeId, revision: statRevision(file, document), viewable };
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    return failed(session, nativeId, error);
  }
}

/**
 * A file's revision as a listing records it: a document's Drive version, another file's md5Checksum.
 * @param {Record<string, any>} file @param {boolean} document
 */
function statRevision(file, document) {
  const version = typeof file.version === 'string' && /^\d{1,30}$/.test(file.version) ? file.version : null;
  if (document) return version === null ? null : `version:${version}`;
  const { md5 } = listedFields(file);
  return md5 === null ? null : `md5:${md5}`;
}

/**
 * The located document read and converted, its images remembered for openMedia.
 * @param {Session} session @param {ReadItemRequest} request @param {OperationContext} op @param {Located} doc
 * @returns {Promise<ItemResult>}
 */
async function readLocated(session, request, op, doc) {
  const url = `${DOCS_DOCUMENTS}/${encodeURIComponent(doc.id)}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`;
  const json = await session.drive.getJson(op, url, 'Google Docs document', { allow404: true });
  if (json === null) throw docErrors.docGone(doc.label);
  if (!isRecord(json) || json.documentId !== doc.id) throw docErrors.docAnsweredForOther(doc.label);
  const { tab, tabId } = chosenTab(doc.label, json, request.tab ?? null);
  const after = await session.drive.getFile(op, doc.id, FILE_FIELDS, 'Google Docs document metadata');
  if (after === null || after.trashed === true || `version:${after.version}` !== doc.revision) {
    throw docErrors.docChangedWhileRead(doc.label);
  }
  const viewRevision = viewRevisionOf(json);
  const images = deferredImages(doc, tab, viewRevision);
  const item = { doc: { id: doc.id, shown: doc.shown }, path: doc.path, label: doc.label };
  const read = { id: doc.id, tabId, tab };
  const names = new Map(images.map((image) => [image.objectId, { name: image.name }]));
  const { converted, markdown, warnings } = checkedConversion(session, item, request, read, names, op.limits);
  for (const image of images) rememberViewImage({ sourceId: session.sourceId, nativeId: doc.id, ...image });
  const media = [...new Map(images.map((image) => [image.name, image])).values()].map((image) => ({
    name: image.name,
    handle: image.handle,
    origin: converted.imageOrigins.get(image.objectId) ?? null,
    fingerprint: null,
  }));
  const mediaSizes = images.flatMap((image) => (image.size ? [{ handle: image.handle, ...image.size }] : []));
  return {
    kind: 'ready',
    nativeId: doc.id,
    pageId: request.pageId,
    revision: doc.revision,
    ...(viewRevision === null ? {} : { viewRevision }),
    normalizationVersion: GOOGLE_DRIVE_MARKDOWN_NORMALIZATION,
    fetchedAt: new Date().toISOString(),
    document: doc.path,
    markdown,
    locations: { kind: 'ranges', ranges: converted.ranges },
    media,
    mediaSizes,
    diagnostics: warnings,
    observed: { drive_file: doc.id, drive_revision: doc.revision, drive_mime: DOC_MIME },
  };
}

/**
 * Every usable image of the tab, as a handle and a media name (by handle, no download). A handle is bound to
 * the view revision, or without one to the image's contentUri (a replaced image has a new one), never to the
 * lagging Drive version alone: an image replaced in an edit gets a new address, past the browser's cache.
 * @param {Located} doc @param {any} tab @param {string | null} viewRevision
 */
function deferredImages(doc, tab, viewRevision) {
  const objectIds = referencedInlineObjects(tab).filter((objectId) => inlineImage(tab, objectId).ok);
  return objectIds.map((objectId) => {
    const image = /** @type {{ ok: true, contentUri: string }} */ (inlineImage(tab, objectId));
    const handle = viewHandle(doc.id, objectId, viewRevision ?? `uri:${image.contentUri}`);
    const name = `${MEDIA_FOLDER}/${handle.slice('view:'.length)}.${VIEW_EXTENSION}`;
    return { objectId, handle, name, contentUri: image.contentUri, size: inlineImageSize(tab, objectId) };
  });
}

/**
 * The tab to show: the named one (child tabs included), else the only one.
 * @param {string} label @param {Record<string, any>} doc @param {string | null} wanted
 */
function chosenTab(label, doc, wanted) {
  /** @type {any[]} */
  const tabs = [];
  const walk = (/** @type {any[]} */ list) => {
    for (const tab of list) {
      tabs.push(tab);
      if (Array.isArray(tab?.childTabs)) walk(tab.childTabs);
    }
  };
  walk(Array.isArray(doc.tabs) ? doc.tabs : []);
  if (tabs.length === 0 && wanted === null) return { tab: isRecord(doc.body) ? doc : {}, tabId: null };
  const tabIdOf = (/** @type {any} */ tab) =>
    typeof tab?.tabProperties?.tabId === 'string' ? tab.tabProperties.tabId : null;
  const chosen = wanted === null ? (tabs.length === 1 ? tabs[0] : null) : tabs.find((tab) => tabIdOf(tab) === wanted);
  if (wanted === null && tabs.length > 1) throw docErrors.docTabs(label, tabs.length);
  if (!chosen || !isRecord(chosen.documentTab)) {
    throw new SourceFailure('SOURCE_ITEM_MISSING', `${label} has no tab with this ID`, { fix: 'Open the tab again.' });
  }
  return { tab: chosen.documentTab, tabId: tabIdOf(chosen) };
}

/**
 * The image behind a handle a recent readItem of this source gave for the document.
 * @param {Session} session @param {OpenMediaRequest} request @param {OperationContext} op
 * @returns {Promise<MediaResult>}
 */
export async function openDocMedia(session, request, op) {
  const uri = viewImageUri(session.sourceId, request.nativeId, request.handle);
  try {
    checkOperation(op);
    if (uri === null) {
      throw new SourceFailure('SOURCE_ITEM_MISSING', 'this image link of the view has expired', {
        fix: 'Reload the page.',
      });
    }
    const fetched = await fetchImage(op, uri);
    if (fetched.bytes.byteLength > op.limits.maxMediaBytes) {
      throw new SourceFailure(
        'SOURCE_LIMIT_EXCEEDED',
        `the image has ${fetched.bytes.byteLength} bytes (limit ${op.limits.maxMediaBytes})`,
      );
    }
    return { kind: 'ready', bytes: fetched.bytes, mediaType: fetched.mediaType, revision: null };
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    const { code, message, fix, retryable } = error;
    const diagnostic = session.safe.diagnostic({
      code,
      operation: 'readMedia',
      nativeId: request.nativeId,
      message,
      fix,
      retryable,
    });
    return { kind: 'error', diagnostic, retryable, retryAfterMs: error.retryAfterMs ?? null };
  }
}

/** @param {Session} session @param {string} nativeId @param {string} message @returns {ItemProblem} */
const missing = (session, nativeId, message) => ({
  kind: 'missing',
  nativeId,
  diagnostic: session.safe.diagnostic({ code: 'SOURCE_ITEM_MISSING', operation: 'readPage', nativeId, message }),
});

/** @param {Session} session @param {string} nativeId @param {SourceFailure} error @returns {ItemProblem} */
function failed(session, nativeId, error) {
  const { code, message, fix, retryable } = error;
  const origin = error.origin ?? null;
  const diagnostic = session.safe.diagnostic({
    code,
    operation: 'readPage',
    nativeId,
    message,
    fix,
    retryable,
    origin,
  });
  return { kind: 'error', nativeId, diagnostic, retryable, retryAfterMs: error.retryAfterMs ?? null };
}
