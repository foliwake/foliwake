// readPage of a Google Docs session: the listed revision is checked before and after the document JSON and
// every image were acquired (observed-current: any difference is SOURCE_CHANGED), the selected tab is
// converted (convert.ts), and the output is checked for credential values and temporary access URLs.
import type { OperationContext, Origin, PageResult, ReadPageRequest } from 'foliwake/plugin-api';

import { convertTab } from './convert.js';
import { accessUris, selectTab, uriPath } from './doc-tabs.js';
import { DOC_MIME } from './drive.js';
import type { DriveFile } from './drive-file.js';
import { isRecord } from './json.js';
import { acquireImages } from './page-images.js';
import type { AcquiredImage } from './page-images.js';
import { checkPageOutput, pageWarnings } from './page-output.js';
import { MAX_WARNINGS } from './session-check.js';
import type { Scan, SessionState } from './session-state.js';
import type { PageMapping } from './settings.js';
import { documentPathOf } from './settings.js';
import { SourceFailure } from './source-failure.js';

export const NORMALIZATION_VERSION = 'google-docs/1';
export const DOCS_DOCUMENTS = 'https://docs.googleapis.com/v1/documents';
const PAGE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A page that is not there (a warning), with the fix to show. */
type Missing = { missing: string; fix: string | null };

/** The document's file before it is read, or a Missing (throws for a changed or wrong file). */
function checkBefore(
  before: DriveFile | null,
  documentId: string,
  scan: Scan,
  expectedRevision: string | null,
): DriveFile | Missing {
  if (!before) {
    const missing = `document ${documentId} was not found or is no longer shared with this source`;
    return { missing, fix: 'Check that the document exists and is shared (Viewer).' };
  }
  if (before.trashed) return { missing: `document ${documentId} is in the trash`, fix: null };
  if (before.mimeType !== DOC_MIME) {
    throw new SourceFailure('SOURCE_UNSUPPORTED', `${documentId} is not a Google Docs document`, {
      fix: 'Map only Google Docs documents (no shortcuts, Word files or PDFs).',
    });
  }
  if (scan.folder && !before.parents.includes(scan.folder.id)) {
    const missing = `document ${documentId} is no longer in folder ${scan.folder.id}`;
    return { missing, fix: 'Move it back into the folder or remove its mapping.' };
  }
  if (before.version !== expectedRevision) {
    const versions = `Drive version ${expectedRevision ?? 'none'} → ${before.version ?? 'none'}`;
    const message = `document ${documentId} changed after it was listed (${versions})`;
    throw new SourceFailure('SOURCE_CHANGED', message, { retryable: true, fix: 'Sync again.' });
  }
  return before;
}

/** The document JSON with every tab, suggestions rejected; null when it is gone. */
async function readDocument(state: SessionState, op: OperationContext, documentId: string) {
  const query = 'includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS';
  const url = `${DOCS_DOCUMENTS}/${encodeURIComponent(documentId)}?${query}`;
  const doc = await state.getJson(op, url, 'Google Docs document', { allow404: true });
  if (doc === null) return null;
  if (!isRecord(doc) || doc.documentId !== documentId) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', 'Google Docs answered for another document', { retryable: true });
  }
  return doc;
}

/** The revision must not have moved while the document and its images were read. */
async function checkAfter(state: SessionState, op: OperationContext, documentId: string, before: DriveFile) {
  const after = await state.getFile(op, documentId);
  if (!after || after.trashed || after.version !== before.version) {
    throw new SourceFailure('SOURCE_CHANGED', `document ${documentId} changed while it was read`, {
      retryable: true,
      fix: 'Sync again.',
    });
  }
}

/** The page title: the mapping's, else the document title, else the Drive file name. */
function titleOf(mapping: PageMapping, doc: Record<string, any>, before: DriveFile): string {
  const documentTitle = () => (typeof doc.title === 'string' && doc.title.trim() !== '' ? doc.title.trim() : null);
  return mapping.title ?? documentTitle() ?? before.name.trim();
}

/** Reads one listed page (a ready, missing or failed PageResult). */
export async function readPage(
  state: SessionState,
  request: ReadPageRequest,
  op: OperationContext,
): Promise<PageResult> {
  const scan = state.scans.get(request.scanId);
  if (!scan) throw new Error('google-docs: unknown scan');
  const { nativeId } = request;
  const listed = scan.listed.get(nativeId);
  const docOrigin: Origin = {
    kind: 'element',
    document: listed?.documentId ?? nativeId,
    tab: listed?.mapping?.tabId ?? null,
    element: 'document',
    field: null,
  };
  const missing = (message: string, fix: string | null = null): PageResult => ({
    kind: 'missing',
    nativeId,
    diagnostic: state.diagnostic({
      code: 'SOURCE_ITEM_MISSING',
      severity: 'warning',
      operation: 'readPage',
      nativeId,
      origin: docOrigin,
      message,
      fix,
    }),
  });
  const fail = (failure: SourceFailure): PageResult => ({
    kind: 'error',
    nativeId,
    diagnostic: state.fromFailure(failure, 'readPage', nativeId, docOrigin),
    retryable: failure.retryable,
    retryAfterMs: failure.retryAfterMs,
  });
  if (!listed) return missing('this item was not listed by the scan');
  const { documentId, mapping } = listed;
  if (!mapping) {
    const fix =
      `Add { "documentId": "${documentId}", "path": "/…" } to settings.pages, ` +
      'or set unmappedDocuments to "ignore".';
    return fail(
      new SourceFailure('SOURCE_CONFIG_INVALID', `document ${documentId} in the folder has no page mapping`, { fix }),
    );
  }
  if (!PAGE_ID.test(request.pageId) || request.pageId.length > 64) {
    throw new Error('google-docs: the engine-assigned page ID is invalid');
  }
  try {
    const before = checkBefore(await state.getFile(op, documentId), documentId, scan, request.expectedRevision);
    if ('missing' in before) return missing(before.missing, before.fix);
    const doc = await readDocument(state, op, documentId);
    if (doc === null) return missing(`document ${documentId} was not found or is no longer shared with this source`);
    const choice = selectTab(doc, mapping, documentId);
    if ('missing' in choice) return missing(choice.missing, choice.fix);
    return await readTab(state, op, { request, scan, mapping, documentId, doc, tab: choice.tab, before, docOrigin });
  } catch (error) {
    if (error instanceof SourceFailure) return fail(error);
    throw error;
  }
}

/** What readTab works on: the request, the listed page and its document, the selected tab. */
interface TabRead {
  request: ReadPageRequest;
  scan: Scan;
  mapping: PageMapping;
  documentId: string;
  doc: Record<string, any>;
  tab: any;
  before: DriveFile;
  docOrigin: Origin;
}

/** The selected tab: images acquired, revision re-checked, converted and checked; a ready PageResult. */
async function readTab(state: SessionState, op: OperationContext, read: TabRead): Promise<PageResult> {
  const { request, scan, mapping, documentId, doc, tab, before, docOrigin } = read;
  const { nativeId } = request;
  const tabId = typeof tab?.tabProperties?.tabId === 'string' ? tab.tabProperties.tabId : null;
  const content = tab?.documentTab;
  if (!isRecord(content)) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', 'Google Docs returned a tab without content', { retryable: true });
  }
  // ---- images: acquired now, retained for readMedia
  const document = documentPathOf(mapping);
  const mediaDir = `./${document.replace(/\.md$/, '')}-media`;
  const { names, acquired } = await acquireImages(op, content, { nativeId, documentId, tabId, mediaDir });
  await checkAfter(state, op, documentId, before);
  const title = titleOf(mapping, doc, before);
  const frontMatter = {
    id: request.pageId,
    path: mapping.path,
    title,
    description: mapping.description,
    lang: mapping.lang,
    mappingIndex: mapping.index,
  };
  const converted = convertTab({ documentId, tabId, tab: content, frontMatter, images: names });
  const { markdown, warnings0 } = checkPageOutput(state, op, { documentId, doc, converted, title, acquired });
  for (const item of acquired) {
    storeMedia(scan, nativeId, item, before.version);
  }
  return {
    kind: 'ready',
    nativeId,
    pageId: request.pageId,
    revision: before.version,
    normalizationVersion: NORMALIZATION_VERSION,
    fetchedAt: new Date().toISOString(),
    document,
    markdown,
    locations: { kind: 'ranges', ranges: converted.ranges },
    media: acquired.map((item) => ({
      name: item.name,
      handle: item.handle,
      origin: converted.imageOrigins.get(item.objectId) ?? docOrigin,
    })),
    diagnostics: pageWarnings(state, nativeId, docOrigin, warnings0, converted.warnings.length, MAX_WARNINGS),
  };
}

/** Keeps an acquired image's bytes in the scan, for readMedia. */
function storeMedia(scan: Scan, nativeId: string, item: AcquiredImage, revision: string | null): void {
  scan.media.set(item.handle, { nativeId, bytes: item.bytes, mediaType: item.mediaType, revision });
}
