// readTable of a google-drive-markdown scan (structured-content.md §5.6): a Google Sheet a site's collection names,
// found by its path among the Sheets this scan's own folder listing found (tree.ts), never by an ID or an address
// from the site, and read with the Google connectors' shared Sheets reader. The session's drive.readonly grant
// covers spreadsheets.get; a project with the Sheets API switched off is SOURCE_SCOPE_MISSING.
import { SourceFailure } from '@foliwake/google-docs/http';
import { readSheetTab, type SheetsAccess } from '@foliwake/google-docs/sheets';
import type { OperationContext, ReadTableRequest, TableResult } from 'foliwake/plugin-api';

import type { Scan } from './discovery.js';
import type { Session } from './session.js';

const SCOPE_FIX =
  'Enable the Google Sheets API of the Cloud project of this connection, and keep its drive.readonly grant.';
const VERSION_FIELDS = 'id,version';

function accessOf(session: Session): SheetsAccess {
  return {
    getJson: (op, url, what) => session.drive.getJson(op, url, `Google Sheets ${what}`, { fixScope: SCOPE_FIX }),
    driveVersion: async (op, id) => {
      const file = await session.drive.getFile(op, id, VERSION_FIELDS, 'Google Sheet metadata');
      return typeof file?.version === 'string' && /^\d{1,30}$/.test(file.version) ? file.version : null;
    },
  };
}

const missing = (message: string) => new SourceFailure('COLLECTION_TABLE_MISSING', message);

/** Why the scan has no single Sheet at `path`: a shortcut, another kind of file, nothing, or two of one name. */
function sheetAt(session: Session, scan: Scan, path: string): string {
  const shown = session.safe.shownPath(path);
  const ids = scan.sheets.get(path) ?? [];
  if (ids.length > 1) {
    const message = `${shown}: the folder holds ${ids.length} Google Sheets of this name; the table is ambiguous`;
    throw new SourceFailure('SOURCE_UNSUPPORTED', message, { fix: 'Rename or delete the extra copies.' });
  }
  if (ids.length === 1) return ids[0]!;
  const entry = scan.byPath.get(path);
  if (entry?.kind === 'shortcut') throw missing(`${shown} is a Drive shortcut; shortcuts are never followed`);
  if (entry !== undefined) throw missing(`${shown} is not a Google Sheet`);
  throw missing(`the folder has no Google Sheet ${shown}`);
}

async function readFound(session: Session, scan: Scan, request: ReadTableRequest, op: OperationContext) {
  const id = sheetAt(session, scan, request.path);
  const read = await readSheetTab(accessOf(session), op, id, request);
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
