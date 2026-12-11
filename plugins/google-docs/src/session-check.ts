// checkConnection of a Google Docs session: the configured folder is listed whole and compared with the page
// mapping, or (document list) the first mapped documents are read one by one. Problems are diagnostics; a
// failure that stops the check is the result's last diagnostic.
import type { ConnectionResult, OperationContext, SourceDiagnostic } from 'foliwake/plugin-api';

import { DOC_MIME } from './drive.js';
import type { SessionState } from './session-state.js';
import { SourceFailure } from './source-failure.js';

export const GET_BATCH = 20;
export const MAX_WARNINGS = 100;

const UNMAPPED_FIX = 'Add them to settings.pages or set unmappedDocuments to "ignore".';
const ABSENT_FIX = 'Move the document back into the folder, or remove its page mapping.';
const MISSING_FIX =
  'Check the document ID and share the document with the service account or the authorizing user (Viewer).';

/** The IDs of the Google Docs in the folder (bounded by maxItems and the request budget). */
async function folderDocuments(state: SessionState, op: OperationContext, folderId: string): Promise<Set<string>> {
  const folder = await state.openFolder(op, folderId);
  const present = new Set<string>();
  let pageToken = null;
  do {
    const page = await state.listFolder(op, folder, pageToken);
    for (const file of page.files) {
      if (file.mimeType === DOC_MIME && !file.trashed) present.add(file.id);
    }
    if (present.size > op.limits.maxItems) {
      throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the folder holds more than ${op.limits.maxItems} documents`, {
        fix: 'Raise the item limit or split the folder.',
      });
    }
    pageToken = page.next;
  } while (pageToken !== null);
  return present;
}

/** Folder mode: the whole folder, compared with the mapping. */
async function checkFolder(
  state: SessionState,
  op: OperationContext,
  folderId: string,
  diagnostics: SourceDiagnostic[],
): Promise<void> {
  const { diagnostic, settings, mappingsByDoc, mappedDocs } = state;
  // The whole folder (bounded by maxItems and the request budget), to compare with the mapping.
  const present = await folderDocuments(state, op, folderId);
  const unmapped = [...present].filter((id) => !mappingsByDoc.has(id)).length;
  if (unmapped > 0 && settings.unmappedDocuments === 'error') {
    const message = `${unmapped} document(s) in the folder have no page mapping; a sync reports them as errors`;
    diagnostics.push(
      diagnostic({
        code: 'SOURCE_CONFIG_INVALID',
        severity: 'warning',
        operation: 'checkConnection',
        message,
        fix: UNMAPPED_FIX,
      }),
    );
  }
  // Mapped documents not in the folder are left out of a sync (their published pages stay).
  const absent = mappedDocs.filter((id) => !present.has(id));
  for (const id of absent.slice(0, MAX_WARNINGS)) {
    const pages = (mappingsByDoc.get(id) ?? []).map((m) => m.path).join(', ');
    const message =
      `mapped document ${id} (${pages}) is not in folder ${settings.folderId}; ` +
      'a sync leaves it out and its published page stays until it is unpublished explicitly';
    diagnostics.push(
      diagnostic({
        code: 'SOURCE_ITEM_MISSING',
        severity: 'warning',
        operation: 'checkConnection',
        nativeId: id,
        message,
        fix: ABSENT_FIX,
      }),
    );
  }
  if (present.size === 0) {
    const message = `folder ${settings.folderId} exists but contains no Google Docs documents`;
    diagnostics.push(
      diagnostic({ code: 'SOURCE_EMPTY_DISCOVERY', severity: 'warning', operation: 'checkConnection', message }),
    );
  }
}

/** Why a mapped document cannot be read. */
function missingReason(file: { trashed: boolean } | null): string {
  if (!file) return 'not found or not shared with this source';
  return file.trashed ? 'in the trash' : 'not a Google Docs document';
}

/** Document-list mode: the first GET_BATCH mapped documents, one by one. */
async function checkDocuments(state: SessionState, op: OperationContext, diagnostics: SourceDiagnostic[]) {
  const { diagnostic, mappedDocs } = state;
  for (const id of mappedDocs.slice(0, GET_BATCH)) {
    const file = await state.getFile(op, id);
    if (!file || file.trashed || file.mimeType !== DOC_MIME) {
      const message = `document ${id} is ${missingReason(file)}`;
      diagnostics.push(
        diagnostic({
          code: 'SOURCE_ITEM_MISSING',
          operation: 'checkConnection',
          nativeId: id,
          message,
          fix: MISSING_FIX,
        }),
      );
    }
  }
  if (mappedDocs.length > GET_BATCH) {
    const message = `checked the first ${GET_BATCH} of ${mappedDocs.length} documents`;
    diagnostics.push(
      diagnostic({ code: 'SOURCE_LIMIT_EXCEEDED', severity: 'warning', operation: 'checkConnection', message }),
    );
  }
}

/** The connection check of a session. */
export async function checkConnection(state: SessionState, op: OperationContext): Promise<ConnectionResult> {
  const { settings, binding, ctx, sourceId } = state;
  const target =
    settings.folderId !== null
      ? `Google Drive folder ${settings.folderId}`
      : `${state.mappedDocs.length} Google Docs document(s)`;
  const diagnostics: SourceDiagnostic[] = [];
  try {
    if (settings.folderId !== null) await checkFolder(state, op, settings.folderId, diagnostics);
    else await checkDocuments(state, op, diagnostics);
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    const failure = state.fromFailure(error, 'checkConnection', null, null);
    return { ok: false, target, revision: null, binding, diagnostics: [...diagnostics, failure] };
  }
  const ok = !diagnostics.some((d) => d.severity === 'error');
  ctx.logger.info(`google-docs ${sourceId}: connection check ${ok ? 'passed' : 'found problems'}`);
  return { ok, target, revision: null, binding, diagnostics };
}
