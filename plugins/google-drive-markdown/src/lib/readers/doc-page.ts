// readPage and readMedia of a Google Docs document in a google-drive-markdown scan (`docs: read`).
// Observed-current, like the google-docs connector: Google has no API for a document's content at a past
// revision, so the document is read as it is now and checked against the Drive `version` it was listed with,
// before and after its JSON and every image were acquired; any difference is SOURCE_CHANGED (never newer
// content under an older revision). Pending suggestions are never read (PREVIEW_WITHOUT_SUGGESTIONS).

/*
 * Images inserted in the document are part of it: downloaded once while the page is read (doc-images.ts), kept
 * in the scan and served by readMedia unchanged. They are named by their content (`doc-media/<sha-256>.<ext>`
 * beside the document), so equal images are one file however often the documents of a folder use them.
 */
import { convertCollectionDocument } from '@foliwake/google-docs/blocks';
import { containsTemporaryAccessUrl } from '@foliwake/google-docs/urls';
import { DOC_MIME } from '@foliwake/google-docs/drive';
import { SourceFailure, isRecord } from '@foliwake/google-docs/http';
import type {
  MediaReference,
  MediaResult,
  OperationContext,
  Origin,
  PageResult,
  SourceSession,
} from 'foliwake/plugin-api';

import type { Scan } from '../discovery.js';
import { GOOGLE_DRIVE_MARKDOWN_NORMALIZATION } from '../policy.js';
import type { PageItem } from '../read-markdown.js';
import type { SafeText } from '../safe-text.js';
import type { Session } from '../session.js';
import { checkedConversion, singleTab } from './doc-conversion.js';
import * as docErrors from './doc-errors.js';
import { acquireImages, type Acquired } from './doc-images.js';

export { checkedConversion, singleTab } from './doc-conversion.js';
export { acquireImages, isDocMediaHandle } from './doc-images.js';

type PageRequest = Parameters<SourceSession['readPage']>[0];

/** An image of a document, as readMedia serves it. */
export type DocMedia = {
  bytes: Uint8Array;
  mediaType: string;
  revision: string | null;
  /** the documents of this scan that use it */
  nativeIds: Set<string>;
};

const DOCS_DOCUMENTS = 'https://docs.googleapis.com/v1/documents';
const FILE_FIELDS = 'id,mimeType,version,trashed';

/** The page of a listed document, or this page's error. */
export async function readDocPage(
  session: Session,
  scan: Scan,
  item: PageItem,
  request: PageRequest,
  op: OperationContext,
): Promise<PageResult> {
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

/** Where an error of a document is shown when it has no place of its own: the whole document. */
export const docOrigin = (item: { doc?: { id: string } | null; nativeId: string }): Origin => ({
  kind: 'element',
  document: item.doc?.id ?? item.nativeId,
  tab: null,
  element: 'document',
  field: null,
});

/** A listed native document without page metadata or media, at its exact Drive version. */
export async function readDocCollection(session: Session, item: PageItem, maxBytes: number, op: OperationContext) {
  const revision = item.revision;
  if (revision === null) throw docErrors.docWithoutVersion(item.label);
  const { id, tab, tabId } = await readTab(session, item, revision, op);
  await checkVersion(session, item, revision, op, true);
  const converted = convertCollectionDocument({ documentId: id, tabId, tab, images: new Map(), blocks: null });
  const [problem] = converted.errors;
  if (problem)
    throw new SourceFailure(
      problem.code,
      docErrors.docConversion(item.label, problem.message, converted.errors.length - 1),
      { fix: problem.fix, origin: problem.origin },
    );
  const bytes = new TextEncoder().encode(converted.markdown);
  if (bytes.length > maxBytes) throw docErrors.docTooLarge(item.label, bytes.length, maxBytes);
  if (session.safe.markdownLeaks(converted.markdown)) throw docErrors.docCredential(item.label);
  if (containsTemporaryAccessUrl(converted.markdown)) throw docErrors.docTemporaryUrl(item.label);
  return { bytes, revision };
}

/** The document's tab and images, read between two checks of its Drive version. */
async function readDocument(session: Session, item: PageItem, request: PageRequest, op: OperationContext) {
  const read = await readTab(session, item, request.expectedRevision, op);
  const images = await acquireImages(item, read.tab, read.tabId, op);
  await checkVersion(session, item, request.expectedRevision, op, true);
  return { ...read, images };
}

async function readTab(session: Session, item: PageItem, revision: string | null, op: OperationContext) {
  const id = (item.doc as NonNullable<PageItem['doc']>).id;
  await checkVersion(session, item, revision, op);
  const query = 'includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS';
  const url = `${DOCS_DOCUMENTS}/${encodeURIComponent(id)}?${query}`;
  const doc = await session.drive.getJson(op, url, 'Google Docs document', { allow404: true });
  if (doc === null) throw docErrors.docGone(item.label);
  if (!isRecord(doc) || doc.documentId !== id) throw docErrors.docAnsweredForOther(item.label);
  return { id, ...singleTab(item, doc), doc };
}

/** Throws unless Drive still shows the document at the version it was listed with. */
async function checkVersion(
  { drive }: Session,
  item: PageItem,
  expected: string | null,
  op: OperationContext,
  after = false,
) {
  const id = (item.doc as NonNullable<PageItem['doc']>).id;
  const file = await drive.getFile(op, id, FILE_FIELDS, 'Google Docs document metadata');
  if (file === null || file.trashed === true) throw docErrors.docGone(item.label);
  const version = typeof file.version === 'string' ? `version:${file.version}` : null;
  if (version === expected && expected === item.revision) return;
  if (after) throw docErrors.docChangedWhileRead(item.label);
  throw docErrors.docChanged(item.label, expected, version);
}

/**
 * The converted page, after the checks every page passes (size, credentials, temporary URLs); its images are
 * kept in the scan for readMedia.
 */
function readyPage(
  session: Session,
  scan: Scan,
  item: PageItem,
  request: PageRequest,
  read: Awaited<ReturnType<typeof readDocument>>,
  limits: { maxPageBytes: number },
): PageResult {
  const images = new Map(read.images.map((a) => [a.objectId, { name: a.name }]));
  const { converted, markdown, warnings } = checkedConversion(session, item, request, read, images, limits);
  const media = keepMedia(scan, request.nativeId, item, read.images, converted.imageOrigins);
  const observed = { drive_file: read.id, drive_revision: item.revision, drive_mime: DOC_MIME };
  const ranges = { kind: 'ranges' as const, ranges: converted.ranges };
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
 * The page's media references (one per distinct image), with the bytes kept in the scan.
 * `origins`: inline object ID → where the document shows it first.
 */
function keepMedia(
  scan: Scan,
  nativeId: string,
  item: PageItem,
  acquired: Acquired[],
  origins: Map<string, Origin>,
): MediaReference[] {
  const references = new Map<string, MediaReference>();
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

/** An image of a document read in this scan, unchanged; only for a document that uses it. */
export function readDocMedia(
  { safe }: { safe: SafeText },
  scan: Scan,
  request: { nativeId: string; handle: string },
  op: OperationContext,
): MediaResult {
  const kept = scan.docMedia.get(request.handle);
  const fail = (code: string, message: string, retryable = false) => ({
    kind: 'error' as const,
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
