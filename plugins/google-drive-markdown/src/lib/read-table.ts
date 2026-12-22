// readTable of a google-drive-markdown scan (structured-content.md §5.6): a Google Sheet a site's collection names,
// found by its path among the Sheets this scan's own folder listing found (tree.ts), never by an ID or an address
// from the site, and read with the Google connectors' shared Sheets reader. Each revision marker is read with the
// Sheet's metadata and its folder ancestry up to the root of the listing: a Sheet moved out of the tree, trashed or
// replaced by another kind of file between the listing and the read is never read. The session's drive.readonly
// grant covers spreadsheets.get; a project with the Sheets API switched off is SOURCE_SCOPE_MISSING.
import { FOLDER_MIME } from '@foliwake/google-docs/drive';
import { SourceFailure } from '@foliwake/google-docs/http';
import { readSheetTab, SHEET_MIME, type SheetsAccess } from '@foliwake/google-docs/sheets';
import type { OperationContext, ReadTableRequest, TableResult } from 'foliwake/plugin-api';

import type { Scan } from './discovery.js';
import type { Session } from './session.js';

const SCOPE_FIX =
  'Enable the Google Sheets API of the Cloud project of this connection, and keep its drive.readonly grant.';
const SHEET_FIELDS = 'id,mimeType,trashed,parents,version';
const FOLDER_FIELDS = 'id,mimeType,trashed,parents';

const missing = (message: string) => new SourceFailure('COLLECTION_TABLE_MISSING', message);

/** The folders from the Sheet's parent up to the root: [path, id, the ID its parent must have] each. */
function ancestry(scan: Scan, path: string): [string, string, string][] {
  const chain: [string, string, string][] = [];
  const segments = path.split('/').slice(0, -1);
  for (let depth = segments.length; depth > 0; depth -= 1) {
    const folder = segments.slice(0, depth).join('/');
    const parent = depth === 1 ? scan.root! : scan.byPath.get(segments.slice(0, depth - 1).join('/'))?.id;
    const id = scan.byPath.get(folder)?.id;
    if (id === undefined || parent === undefined) throw missing('the folder of the Google Sheet was not listed');
    chain.push([folder, id, parent]);
  }
  return chain;
}

/** The metadata of a file, which must still be of `mimeType`, not in the trash, and a child of `parent`. */
async function placed(session: Session, op: OperationContext, id: string, expected: Expected) {
  const fields = expected.mimeType === SHEET_MIME ? SHEET_FIELDS : FOLDER_FIELDS;
  const file = await session.drive.getFile(op, id, fields, 'Google Sheet metadata');
  if (file === null) throw missing(`${expected.shown} is gone or no longer shared with this source`);
  const parents = Array.isArray(file.parents) ? file.parents : [];
  if (file.mimeType !== expected.mimeType || file.trashed === true || !parents.includes(expected.parent)) {
    throw missing(`${expected.shown} is no longer where the folder listing found it`);
  }
  return file;
}

type Expected = { mimeType: string; parent: string; shown: string };

/** The marker of the Sheet at `path` (its Drive `version`, or null), after checking it and its ancestry. */
async function markerOf(session: Session, scan: Scan, path: string, op: OperationContext, id: string) {
  const chain = ancestry(scan, path);
  const parent = chain[0]?.[1] ?? scan.root!;
  const shown = session.safe.shownPath(path);
  const sheet = await placed(session, op, id, { mimeType: SHEET_MIME, parent, shown });
  for (const [folder, folderId, folderParent] of chain) {
    const expected = { mimeType: FOLDER_MIME, parent: folderParent, shown: session.safe.shownPath(folder) };
    await placed(session, op, folderId, expected);
  }
  return typeof sheet.version === 'string' && /^\d{1,30}$/.test(sheet.version) ? sheet.version : null;
}

function accessOf(session: Session, scan: Scan, path: string): SheetsAccess {
  return {
    getJson: (op, url, what) => session.drive.getJson(op, url, `Google Sheets ${what}`, { fixScope: SCOPE_FIX }),
    marker: (op, id) => markerOf(session, scan, path, op, id),
  };
}

/** Why the scan has no single Sheet at `path`: a shortcut, another kind of file, nothing, or two of one name. */
function sheetAt(session: Session, scan: Scan, path: string): string {
  const shown = session.safe.shownPath(path);
  const found = scan.sheets.get(path);
  if (found !== undefined && found.count > 1) {
    const message = `${shown}: the folder holds ${found.count} Google Sheets of this name; the table is ambiguous`;
    throw new SourceFailure('SOURCE_UNSUPPORTED', message, { fix: 'Rename or delete the extra copies.' });
  }
  if (found !== undefined && scan.root !== null) return found.id;
  const entry = scan.byPath.get(path);
  if (entry?.kind === 'shortcut') throw missing(`${shown} is a Drive shortcut; shortcuts are never followed`);
  if (entry !== undefined) throw missing(`${shown} is not a Google Sheet`);
  throw missing(`the folder has no Google Sheet ${shown}`);
}

async function readFound(session: Session, scan: Scan, request: ReadTableRequest, op: OperationContext) {
  const id = sheetAt(session, scan, request.path);
  const read = await readSheetTab(accessOf(session, scan, request.path), op, id, request);
  if (read.kind === 'missing') throw missing(`${session.safe.shownPath(request.path)}: ${read.why}`);
  return { kind: 'ready', path: request.path, tab: request.tab, table: read.table, revision: read.revision } as const;
}

/** One Sheet tab of the scan's folder tree as a typed table, `missing`, or `error`. */
export async function readTable(
  session: Session,
  scan: Scan,
  request: ReadTableRequest,
  op: OperationContext,
): Promise<TableResult> {
  const { path, tab } = request;
  try {
    return await readFound(session, scan, request, op);
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    const { code, message, fix, retryable, retryAfterMs } = error;
    const diagnostic = session.safe.diagnostic({ code, operation: 'readTable', message, fix, retryable });
    if (code === 'COLLECTION_TABLE_MISSING') return { kind: 'missing', path, tab, diagnostic };
    return { kind: 'error', path, tab, diagnostic, retryable, retryAfterMs };
  }
}
