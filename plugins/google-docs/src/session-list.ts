// listItems of a Google Docs session: one batch of pages per call, from the folder listing (page by page) or
// from the mapped documents (read one by one with files.get). Each batch is cached under its cursor, so a
// repeated call returns the same items; a document whose version moves while it is listed is SOURCE_CHANGED.
import type { ItemBatch, ItemDescriptor, OperationContext } from 'foliwake/plugin-api';

import { DOC_MIME } from './drive.js';
import type { DriveFolder } from './drive.js';
import { checkOperation } from './approved-fetch.js';
import { GET_BATCH } from './session-check.js';
import type { Scan, SessionState, Step } from './session-state.js';
import type { PageMapping } from './settings.js';
import { nativeIdOf } from './settings.js';
import { SourceFailure } from './source-failure.js';
import { containsTemporaryAccessUrl } from './urls.js';

/** Adds one page to the batch (when in scope and not listed yet). */
type AddItem = (
  nativeId: string,
  documentId: string,
  mapping: PageMapping | null,
  revision: string | null,
  title: string,
) => void;

/** The adder of one batch: records the page in the scan and pushes its descriptor to `items`. */
function itemAdder(scan: Scan, op: OperationContext, items: ItemDescriptor[]): AddItem {
  return (nativeId, documentId, mapping, revision, title) => {
    if (scan.scope && !scan.scope.has(nativeId)) return;
    if (scan.listed.has(nativeId)) return;
    scan.listed.set(nativeId, { documentId, mapping, revision });
    if (scan.listed.size > op.limits.maxItems) {
      throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the source lists more than ${op.limits.maxItems} pages`, {
        fix: 'Raise the item limit or split the folder.',
      });
    }
    const safeTitle = title && !containsTemporaryAccessUrl(title) ? title.slice(0, 500) : '';
    items.push({ nativeId, revision, ...(safeTitle ? { title: safeTitle } : {}) });
  };
}

/** One page of the folder listing; the next step, or null when the listing is complete. */
async function listFolderStep(
  state: SessionState,
  scan: Scan,
  folder: DriveFolder,
  step: Step,
  op: OperationContext,
  add: AddItem,
): Promise<Step | null> {
  const page = await state.listFolder(op, folder, step.pageToken);
  for (const file of page.files) {
    if (file.mimeType !== DOC_MIME || file.trashed) continue;
    if (scan.seenDocs.has(file.id)) {
      if (scan.seenDocs.get(file.id) !== file.version) {
        throw new SourceFailure('SOURCE_CHANGED', `document ${file.id} changed while the folder was listed`, {
          retryable: true,
          fix: 'Sync again.',
        });
      }
      continue;
    }
    scan.seenDocs.set(file.id, file.version);
    const mappings = state.mappingsByDoc.get(file.id);
    if (mappings) {
      for (const mapping of mappings) {
        add(nativeIdOf(mapping), file.id, mapping, file.version, file.name);
      }
    } else if (state.settings.unmappedDocuments === 'error') add(file.id, file.id, null, file.version, file.name);
  }
  if (page.next !== null) return { phase: 'folder', pageToken: page.next, index: 0 };
  // Discovery is the folder's content: mapped documents not in it are not listed.
  // Before declaring the listing complete (possibly empty), re-check that the folder
  // still exists and is readable — a vanished or inaccessible folder is never "empty".
  await state.openFolder(op, folder.id);
  return null;
}

/** The documents an item-scoped scan or the document list reads, in order. */
function candidatesOf(state: SessionState, scan: Scan): string[] {
  const { mappingsByDoc, mappingsByNative, mappedDocs, settings } = state;
  const wanted = (docId: string) =>
    !scan.scope ||
    (mappingsByDoc.get(docId) ?? []).some((m) => scan.scope?.has(nativeIdOf(m))) ||
    scan.scope.has(docId);
  const unmappedInScope =
    scan.folder && scan.scope && settings.unmappedDocuments === 'error'
      ? [...scan.scope].filter((n) => !mappingsByNative.has(n))
      : [];
  return [...new Set([...mappedDocs, ...unmappedInScope])].filter(wanted);
}

/**
 * Item-scoped scans (both modes) and the explicit document list: every
 * relevant mapped document, read one by one with files.get.
 * - Folder mode: a document not (or no longer) in the folder is not
 *   listed, like in a full folder listing.
 * - Document-list mode: every configured document is listed; a missing
 *   one (404, trashed, not a Doc) has revision null and readPage returns
 *   `missing`, so the new snapshot is not selected. Access (403) and
 *   temporary errors (429, 5xx, network) throw with their own code.
 */
async function listMappedStep(
  state: SessionState,
  scan: Scan,
  step: Step,
  op: OperationContext,
  add: AddItem,
): Promise<Step | null> {
  const candidates = candidatesOf(state, scan);
  const batch = candidates.slice(step.index, step.index + GET_BATCH);
  for (const docId of batch) {
    const file = await state.getFile(op, docId);
    const usable = file !== null && !file.trashed && file.mimeType === DOC_MIME;
    if (scan.folder && !(usable && file.parents.includes(scan.folder.id))) continue;
    const revision = usable ? file.version : null;
    const title = file?.name ?? '';
    if (scan.seenDocs.has(docId) && scan.seenDocs.get(docId) !== revision) {
      throw new SourceFailure('SOURCE_CHANGED', `document ${docId} changed while the source was listed`, {
        retryable: true,
      });
    }
    scan.seenDocs.set(docId, revision);
    const mappings = state.mappingsByDoc.get(docId);
    if (mappings) {
      for (const mapping of mappings) {
        add(nativeIdOf(mapping), docId, mapping, revision, title);
      }
    } else add(docId, docId, null, revision, title);
  }
  const end = step.index + batch.length;
  return end < candidates.length ? { phase: 'mapped', pageToken: null, index: end } : null;
}

/** The batch of `items` with the cursor of `next` (registered in the scan), or the complete last batch. */
function batchOf(scan: Scan, items: ItemDescriptor[], next: Step | null): ItemBatch {
  if (next === null) return { items, next: null, complete: true };
  scan.seq += 1;
  const nextKey = `${scan.id}.${scan.seq}`;
  scan.steps.set(nextKey, next);
  return { items, next: nextKey, complete: false };
}

/** One batch of the scan's pages after `cursor` (null: the first batch). */
export async function listItems(
  state: SessionState,
  scanId: string,
  cursor: string | null,
  op: OperationContext,
): Promise<ItemBatch> {
  const scan = state.scans.get(scanId);
  if (!scan) throw new Error('google-docs: unknown scan');
  const key = cursor ?? '';
  const cached = scan.results.get(key);
  if (cached) return { ...cached, items: [...cached.items] };
  const first: Step = { phase: scan.folder && !scan.scope ? 'folder' : 'mapped', pageToken: null, index: 0 };
  const step: Step | undefined = cursor === null ? first : scan.steps.get(cursor);
  if (!step) throw new Error('google-docs: invalid cursor');
  checkOperation(op);
  const items: ItemDescriptor[] = [];
  const add = itemAdder(scan, op, items);
  const folder = scan.folder;
  const next =
    step.phase === 'folder' && folder
      ? await listFolderStep(state, scan, folder, step, op, add)
      : await listMappedStep(state, scan, step, op, add);
  const batch = batchOf(scan, items, next);
  scan.results.set(key, batch);
  if (batch.complete) state.ctx.logger.info(`google-docs ${state.sourceId}: listed ${scan.listed.size} page(s)`);
  return { ...batch, items: [...items] };
}
