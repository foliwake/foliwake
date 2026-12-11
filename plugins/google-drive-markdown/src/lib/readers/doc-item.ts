// readItem and openMedia of a google-drive-markdown session (`docs: read`): ONE Google Docs document read by
// its file ID for an author's view, without a scan and without listing the folder (foliwake/plugin-api).

/*
 * The document must be part of the source: a Google Docs document whose parent chain reaches the root folder
 * (doc-folders.ts), under names a listing would read. Anything else is `missing`, so the server never becomes
 * a reader of every document shared with its Google account. Like readPage, the tab is read between two
 * checks of the Drive version (a change in between is SOURCE_CHANGED), pending suggestions are not read, and
 * the Markdown passes the same checks (conversion errors, size, credentials, temporary URLs); see doc-view.ts.
 *
 * Images are NOT downloaded: each is named by a handle (view-media.js) that openMedia resolves while the
 * contentUri behind it is still valid, through the same fetchImage (allowed hosts, image types, sniffed bytes,
 * size limit).
 *
 * `unchanged` is decided by the Docs revisionId, not by the Drive version: Drive's `version` and `modifiedTime`
 * of a Google Doc lag behind edits by minutes, while the revisionId changes with every edit at once. A ready
 * page carries `viewRevision` (`docs:<revisionId>`), taken from the same documents.get response whose content
 * was converted, so an edit made during the read cannot be recorded as read; its image handles are bound to it
 * too (without it, to each image's contentUri), so an image replaced in an edit gets a new address. The answer
 * is `unchanged` after files.get and one
 * documents.get with the `revisionId` field mask only when both marks still hold: the Drive version is
 * `knownRevision` (a move or rename changes it, and with it the document's path or membership) and the
 * revisionId is `knownViewRevision` (any content edit changes it at once). The 30 s settle rule on Drive's
 * modifiedTime is gone: the revisionId comes from the converted response itself, so a read can never be
 * recorded as newer than its content. The id is opaque, per reader and valid for about a day; Google gives it
 * only to a reader with edit access. A new id for the same content, or none at all, only costs a full read.
 *
 * statItem (authors.locate) is that one files.get alone, for any file of the snapshot: its revision written as
 * a listing writes it (tree.ts entryOf) and whether readItem can show it (a Google Docs document read here).
 */
import { DOC_MIME } from '@foliwake/google-docs/drive';
import { SourceFailure, checkOperation } from '@foliwake/google-docs/http';
import { fetchImage } from '@foliwake/google-docs/media';
import { viewImageUri } from '@foliwake/google-docs/view-media';
import type {
  ItemResult,
  ItemStat,
  MediaResult,
  OpenMediaRequest,
  OperationContext,
  ReadItemRequest,
} from 'foliwake/plugin-api';

import type { Session } from '../session.js';
import { listedFields } from '../settle.js';
import { documentPath } from './doc-folders.js';
import * as docErrors from './doc-errors.js';
import { DOCS_DOCUMENTS, FILE_FIELDS, isViewRevision, readLocated, viewRevisionOf } from './doc-view.js';

type ItemProblem = Extract<ItemResult, { kind: 'missing' | 'error' }>;

const STAT_FIELDS = 'id,mimeType,version,md5Checksum,trashed';

/** The page of one document of the source, its images deferred; `unchanged` at `knownViewRevision`. */
export async function readDocItem(
  session: Session,
  request: ReadItemRequest,
  op: OperationContext,
): Promise<ItemResult> {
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
 */
async function stillAtKnownView(session: Session, op: OperationContext, request: ReadItemRequest) {
  const known = request.knownViewRevision;
  if (!isViewRevision(known)) return false;
  const url = `${DOCS_DOCUMENTS}/${encodeURIComponent(request.nativeId)}?fields=revisionId`;
  const json = await session.drive.getJson(op, url, 'Google Docs document revision', { allow404: true });
  return viewRevisionOf(json) === known;
}

/** The file's revision now and whether readItem can show it, after one files.get. */
export async function statDocItem(
  session: Session,
  request: { nativeId: string },
  op: OperationContext,
): Promise<ItemStat> {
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

/** A file's revision as a listing records it: a document's Drive version, another file's md5Checksum. */
function statRevision(file: Record<string, any>, document: boolean) {
  const version = typeof file.version === 'string' && /^\d{1,30}$/.test(file.version) ? file.version : null;
  if (document) return version === null ? null : `version:${version}`;
  const { md5 } = listedFields(file);
  return md5 === null ? null : `md5:${md5}`;
}

/** Throws when the view handle has expired (synchronous, before any request). */
function assertViewHandle(uri: string | null): asserts uri is string {
  if (uri === null) {
    throw new SourceFailure('SOURCE_ITEM_MISSING', 'this image link of the view has expired', {
      fix: 'Reload the page.',
    });
  }
}

/** Throws when a fetched view image is over the media size limit (synchronous). */
function assertImageSize(bytes: Uint8Array, op: OperationContext): void {
  if (bytes.byteLength > op.limits.maxMediaBytes) {
    throw new SourceFailure(
      'SOURCE_LIMIT_EXCEEDED',
      `the image has ${bytes.byteLength} bytes (limit ${op.limits.maxMediaBytes})`,
    );
  }
}

/** The image behind a handle a recent readItem of this source gave for the document. */
export async function openDocMedia(
  session: Session,
  request: OpenMediaRequest,
  op: OperationContext,
): Promise<MediaResult> {
  const uri = viewImageUri(session.sourceId, request.nativeId, request.handle);
  try {
    checkOperation(op);
    // The checks stay synchronous around the one awaited fetch, as before.
    assertViewHandle(uri);
    const fetched = await fetchImage(op, uri);
    assertImageSize(fetched.bytes, op);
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

const missing = (session: Session, nativeId: string, message: string): ItemProblem => ({
  kind: 'missing',
  nativeId,
  diagnostic: session.safe.diagnostic({ code: 'SOURCE_ITEM_MISSING', operation: 'readPage', nativeId, message }),
});

function failed(session: Session, nativeId: string, error: SourceFailure): ItemProblem {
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
