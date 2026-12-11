// The author's view of ONE located Google Docs document (doc-item.ts readItem): its tab read and converted
// with the checks every page passes, between the files.get that located it and a second one, and its images
// deferred: each named by a handle (@foliwake/google-docs/view-media) that openMedia resolves later. A handle
// and the page's `viewRevision` are bound to the Docs revisionId of the converted response itself.
import { inlineImage, referencedInlineObjects } from '@foliwake/google-docs/convert';
import { DOC_MIME } from '@foliwake/google-docs/drive';
import { SourceFailure, isRecord } from '@foliwake/google-docs/http';
import { inlineImageSize, rememberViewImage, viewHandle } from '@foliwake/google-docs/view-media';
import type { ItemResult, OperationContext, ReadItemRequest } from 'foliwake/plugin-api';

import { GOOGLE_DRIVE_MARKDOWN_NORMALIZATION } from '../policy.js';
import type { Session } from '../session.js';
import { checkedConversion } from './doc-conversion.js';
import * as docErrors from './doc-errors.js';

/** A document of the source, located by its parent chain. */
export type Located = { id: string; label: string; revision: string; path: string; shown: string };

export const DOCS_DOCUMENTS = 'https://docs.googleapis.com/v1/documents';
export const FILE_FIELDS = 'id,name,mimeType,version,trashed,parents';
const MEDIA_FOLDER = 'doc-media';
const VIEW_REVISION_PREFIX = 'docs:';
// The type of a deferred image is known only once it is fetched; its name needs an image extension for the
// content checks, so it is `.png` whatever it is. openMedia serves it with the type its bytes show.
const VIEW_EXTENSION = 'png';

/** Whether a kept view revision is one this reader gives (`docs:<revisionId>`). */
export const isViewRevision = (known: unknown): known is string =>
  typeof known === 'string' && known.startsWith(VIEW_REVISION_PREFIX);

/** The view revision of a documents.get answer (`docs:<revisionId>`), or null without a revisionId. */
export function viewRevisionOf(json: unknown): string | null {
  if (!isRecord(json)) return null;
  const { revisionId } = json;
  if (typeof revisionId !== 'string' || revisionId === '') return null;
  return `${VIEW_REVISION_PREFIX}${revisionId}`;
}

/** The located document read and converted, its images remembered for openMedia. */
export async function readLocated(
  session: Session,
  request: ReadItemRequest,
  op: OperationContext,
  doc: Located,
): Promise<ItemResult> {
  const query = 'includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS';
  const url = `${DOCS_DOCUMENTS}/${encodeURIComponent(doc.id)}?${query}`;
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
  for (const image of images) {
    rememberViewImage({ sourceId: session.sourceId, nativeId: doc.id, ...image });
  }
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
 */
function deferredImages(doc: Located, tab: any, viewRevision: string | null) {
  const objectIds = referencedInlineObjects(tab).filter((objectId) => inlineImage(tab, objectId).ok);
  return objectIds.map((objectId) => {
    const image = inlineImage(tab, objectId) as { ok: true; contentUri: string };
    const handle = viewHandle(doc.id, objectId, viewRevision ?? `uri:${image.contentUri}`);
    const name = `${MEDIA_FOLDER}/${handle.slice('view:'.length)}.${VIEW_EXTENSION}`;
    return { objectId, handle, name, contentUri: image.contentUri, size: inlineImageSize(tab, objectId) };
  });
}

/** Every tab of a document, child tabs after their parent. */
function allTabs(doc: Record<string, any>) {
  const tabs: any[] = [];
  const walk = (list: any[]) => {
    for (const tab of list) {
      tabs.push(tab);
      if (Array.isArray(tab?.childTabs)) walk(tab.childTabs);
    }
  };
  walk(Array.isArray(doc.tabs) ? doc.tabs : []);
  return tabs;
}

const tabIdOf = (tab: any): string | null =>
  typeof tab?.tabProperties?.tabId === 'string' ? tab.tabProperties.tabId : null;

/** The tab to show: the named one (child tabs included), else the only one. */
function chosenTab(label: string, doc: Record<string, any>, wanted: string | null) {
  const tabs = allTabs(doc);
  if (tabs.length === 0 && wanted === null) return { tab: isRecord(doc.body) ? doc : {}, tabId: null };
  const chosen = wanted === null ? (tabs.length === 1 ? tabs[0] : null) : tabs.find((tab) => tabIdOf(tab) === wanted);
  if (wanted === null && tabs.length > 1) throw docErrors.docTabs(label, tabs.length);
  if (!chosen || !isRecord(chosen.documentTab)) {
    throw new SourceFailure('SOURCE_ITEM_MISSING', `${label} has no tab with this ID`, { fix: 'Open the tab again.' });
  }
  return { tab: chosen.documentTab, tabId: tabIdOf(chosen) };
}
