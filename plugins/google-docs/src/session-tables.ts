// readTable of a Google Docs session (structured-content.md §5.6): a Google Sheet a site's collection names, found by
// its name among the Sheets of the configured folder (never by an ID or an address from the site), read with the
// shared Sheets reader (sheets-read.ts). Before the first Sheet is read, the connection is checked for the
// spreadsheets.readonly scope: a grant without it, or a project with the Sheets API off, is SOURCE_SCOPE_MISSING.
import type { OperationContext, ReadTableRequest, TableResult } from 'foliwake/plugin-api';

import type { DriveFolder } from './drive.js';
import { readSheetTab, SHEET_MIME, type SheetsAccess } from './sheets-read.js';
import type { Scan, SessionState } from './session-state.js';
import { SourceFailure } from './source-failure.js';

/** How to give the connection the Sheets scope; existing grants are renewed once (owner decision O16). */
export const SCOPE_FIX =
  'Reconnect the Google account of this source and allow it to see Google Sheets (spreadsheets.readonly); ' +
  'connections made before Sheets were read must be renewed once. Enable the Google Sheets API of the project.';

const missing = (message: string) => new SourceFailure('COLLECTION_TABLE_MISSING', message);

/** At most this many Google Sheets in the configured folder. */
const MAX_SHEETS = 50_000;

/** A requested name in the folder: the first Sheet's ID, and how many Sheets have the name. */
type Found = { id: string; count: number };

/** The folder's Sheets of the requested names, once per scan and set of names. */
const sheetsOfScan = new WeakMap<Scan, { names: Set<string>; found: Promise<Map<string, Found>> }>();

/** The Sheets named `names` in the folder; only those are kept, every Sheet counted against MAX_SHEETS. */
async function listSheets(state: SessionState, folder: DriveFolder, names: Set<string>, op: OperationContext) {
  const found = new Map<string, Found>();
  let pageToken: string | null = null;
  let listed = 0;
  do {
    const page = await state.listSheets(op, folder, pageToken);
    listed += page.files.length;
    if (listed > MAX_SHEETS) {
      throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the folder holds more than ${MAX_SHEETS} Google Sheets`, {
        fix: 'Move Sheets that no collection reads to another folder.',
      });
    }
    for (const file of page.files) {
      if (file.trashed || !names.has(file.name)) continue;
      const known = found.get(file.name);
      found.set(file.name, known ? { ...known, count: known.count + 1 } : { id: file.id, count: 1 });
    }
    pageToken = page.next;
  } while (pageToken !== null);
  return found;
}

/** The names a scan looks for: the tabs the engine named in create(), and `name`. */
function namesOf(state: SessionState, name: string): Set<string> {
  return new Set([...(state.ctx.tables ?? []).map((table) => table.path), name]);
}

/** The ID of the folder's one Sheet named `name`, or null; two of one name are refused. */
async function sheetIn(state: SessionState, scan: Scan, name: string, op: OperationContext): Promise<string | null> {
  let cached = sheetsOfScan.get(scan);
  if (!cached?.names.has(name)) {
    const names = namesOf(state, name);
    cached = { names, found: listSheets(state, scan.folder!, names, op) };
    sheetsOfScan.set(scan, cached);
  }
  const found = (await cached.found).get(name);
  if (found !== undefined && found.count > 1) {
    const message = `the folder holds ${found.count} Google Sheets named "${name}"; the table is ambiguous`;
    throw new SourceFailure('SOURCE_UNSUPPORTED', message, { fix: 'Rename or delete the extra copies.' });
  }
  return found?.id ?? null;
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

/**
 * The marker of the Sheet `name`, after checking its metadata: still a Google Sheet, not in the trash, in the
 * configured folder. A file Drive no longer shows is refused apart from a file without a `version`.
 */
async function markerOf(state: SessionState, folder: DriveFolder, name: string, op: OperationContext, id: string) {
  const file = await state.getFile(op, id, 'Google Sheet metadata');
  if (file === null) throw missing(`the Google Sheet "${name}" is gone or no longer shared with this source`);
  if (file.mimeType !== SHEET_MIME || file.trashed || !file.parents.includes(folder.id)) {
    throw missing(`the Google Sheet "${name}" is no longer in the configured folder`);
  }
  return file.version;
}

function accessOf(state: SessionState, folder: DriveFolder, name: string): SheetsAccess {
  return {
    getJson: (op, url, what) => state.sheets.getJson(op, url, `Google Sheets ${what}`, { fixScope: SCOPE_FIX }),
    marker: (op, id) => markerOf(state, folder, name, op, id),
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

async function readFound(state: SessionState, scan: Scan, request: ReadTableRequest, op: OperationContext) {
  const answer = answerOf(state, request);
  if (scan.folder === null) return answer('missing', missing('Sheets are read from the configured folder only'));
  if (request.path.includes('/')) return answer('missing', missing('Sheets are read from the folder, not subfolders'));
  const id = await sheetIn(state, scan, request.path, op);
  if (id === null) return answer('missing', missing(`the folder has no Google Sheet named "${request.path}"`));
  await checkScope(state, op);
  const read = await readSheetTab(accessOf(state, scan.folder, request.path), op, id, request);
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
