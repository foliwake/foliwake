// readTable of a Google Docs session (structured-content.md §5.6): a Google Sheet a site's collection names, found by
// its name among the Sheets of the configured folder (never by an ID or an address from the site), read with the
// shared Sheets reader (sheets-read.ts). Before the first Sheet is read, the connection is checked for the
// spreadsheets.readonly scope: a grant without it, or a project with the Sheets API off, is SOURCE_SCOPE_MISSING.
import type { OperationContext, ReadTableRequest, TableResult } from 'foliwake/plugin-api';

import type { DriveFolder } from './drive.js';
import { readSheetTab, type SheetsAccess } from './sheets-read.js';
import type { Scan, SessionState } from './session-state.js';
import { SourceFailure } from './source-failure.js';

/** How to give the connection the Sheets scope; existing grants are renewed once (owner decision O16). */
export const SCOPE_FIX =
  'Reconnect the Google account of this source and allow it to see Google Sheets (spreadsheets.readonly); ' +
  'connections made before Sheets were read must be renewed once. Enable the Google Sheets API of the project.';

/** The folder's Sheets by name, once per scan. */
const sheetsOfScan = new WeakMap<Scan, Promise<Map<string, string[]>>>();

async function listSheets(state: SessionState, folder: DriveFolder, op: OperationContext) {
  const byName = new Map<string, string[]>();
  let pageToken: string | null = null;
  do {
    const page = await state.listSheets(op, folder, pageToken);
    for (const file of page.files) {
      if (!file.trashed) byName.set(file.name, [...(byName.get(file.name) ?? []), file.id]);
    }
    pageToken = page.next;
  } while (pageToken !== null);
  return byName;
}

/** The ID of the folder's one Sheet named `name`, or null; two of one name are refused. */
async function sheetIn(state: SessionState, scan: Scan, name: string, op: OperationContext): Promise<string | null> {
  if (!sheetsOfScan.has(scan)) sheetsOfScan.set(scan, listSheets(state, scan.folder!, op));
  const ids = (await sheetsOfScan.get(scan)!).get(name) ?? [];
  if (ids.length > 1) {
    const message = `the folder holds ${ids.length} Google Sheets named "${name}"; the table is ambiguous`;
    throw new SourceFailure('SOURCE_UNSUPPORTED', message, { fix: 'Rename or delete the extra copies.' });
  }
  return ids[0] ?? null;
}

/** The scope check, once per session: the Sheets token must be granted spreadsheets.readonly. */
async function checkScope(state: SessionState, op: OperationContext): Promise<void> {
  if (state.sheets.checked.done) return;
  try {
    await state.sheets.tokens.get(op);
  } catch (error) {
    if (error instanceof SourceFailure && 'missingScopes' in error) {
      const message = 'the Google connection of this source may not read Google Sheets (spreadsheets.readonly)';
      throw new SourceFailure('SOURCE_SCOPE_MISSING', message, { fix: SCOPE_FIX });
    }
    throw error;
  }
  state.sheets.checked.done = true;
}

function accessOf(state: SessionState): SheetsAccess {
  return {
    getJson: (op, url, what) => state.sheets.getJson(op, url, `Google Sheets ${what}`, { fixScope: SCOPE_FIX }),
    driveVersion: async (op, id) => (await state.getFile(op, id, 'Google Sheet metadata'))?.version ?? null,
  };
}

type Answer = (kind: 'missing' | 'error', failure: SourceFailure) => TableResult;

function answerOf(state: SessionState, request: ReadTableRequest): Answer {
  const { path, tab } = request;
  return (kind, failure) => {
    const diagnostic = state.fromFailure(failure, 'readTable', null, null);
    if (kind === 'missing') return { kind, path, tab, diagnostic };
    return { kind, path, tab, diagnostic, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs };
  };
}

const missing = (message: string) => new SourceFailure('COLLECTION_TABLE_MISSING', message);

async function readFound(state: SessionState, scan: Scan, request: ReadTableRequest, op: OperationContext) {
  const answer = answerOf(state, request);
  if (scan.folder === null) return answer('missing', missing('Sheets are read from the configured folder only'));
  if (request.path.includes('/')) return answer('missing', missing('Sheets are read from the folder, not subfolders'));
  const id = await sheetIn(state, scan, request.path, op);
  if (id === null) return answer('missing', missing(`the folder has no Google Sheet named "${request.path}"`));
  await checkScope(state, op);
  const read = await readSheetTab(accessOf(state), op, id, request);
  if (read.kind === 'missing') return answer('missing', missing(`Google Sheet "${request.path}": ${read.why}`));
  return { kind: 'ready', path: request.path, tab: request.tab, table: read.table, revision: read.revision } as const;
}

/** One Sheet tab of the folder as a typed table, `missing`, or `error`. */
export async function readTable(
  state: SessionState,
  request: ReadTableRequest,
  op: OperationContext,
): Promise<TableResult> {
  const scan = state.scans.get(request.scanId);
  if (!scan) throw new Error('google-docs: unknown scan');
  try {
    return await readFound(state, scan, request, op);
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    return answerOf(state, request)('error', error);
  }
}
