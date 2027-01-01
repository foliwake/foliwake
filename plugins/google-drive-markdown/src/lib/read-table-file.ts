// readTableFile of a google-drive-markdown scan (structured-content.md §5.4): a `.csv`, `.json` or `.jsonl` file a
// site's collection names, found by its path among the regular files this scan's own folder listing found (tree.ts),
// never by an ID or an address from the site. Only the paths the engine named are indexed and read; a shortcut is
// never followed and two files of one name are refused. The bytes are downloaded as an image is (settle.ts): only
// the bytes the listing describes, within the engine's byte limit; the revision is the listed checksum.
import { SourceFailure } from '@foliwake/google-docs/http';
import type { OperationContext, ReadTableFileRequest, TableFileResult } from 'foliwake/plugin-api';

import type { Scan } from './discovery.js';
import { isHidden } from './policy.js';
import type { Session } from './session.js';
import { downloadSettled, matchesListing, STILL_SAVING_FIX, stillSaving } from './settle.js';
import type { Entry } from './tree.js';

const missing = (message: string) => new SourceFailure('COLLECTION_TABLE_MISSING', message);

/** A relative path of names: no empty, `.` or `..` segment, no leading `/`, no backslash, nothing hidden. */
function isPlainPath(relative: string): boolean {
  if (relative.includes('\\') || relative.startsWith('/') || isHidden(relative)) return false;
  return relative.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Refuses a path the engine did not name for this session, or one that is not a plain relative path. */
function checkNamed(session: Session, path: string): void {
  if (session.tableFilePaths.has(path) && isPlainPath(path)) return;
  const message = `${session.safe.shownPath(path)} is not a table file of this site's collections`;
  throw new SourceFailure('SOURCE_INVALID_OUTPUT', message);
}

/** Why the scan has no single regular file at `path`: two of one name, a shortcut, another kind, or nothing. */
function fileAt(session: Session, scan: Scan, path: string): Entry {
  const shown = session.safe.shownPath(path);
  const found = scan.tableFiles.get(path);
  if (found !== undefined && found.count > 1) {
    const message = `${shown}: the folder holds ${found.count} files of this name; the table is ambiguous`;
    throw new SourceFailure('SOURCE_UNSUPPORTED', message, { fix: 'Rename or delete the extra copies.' });
  }
  if (found !== undefined && scan.root !== null) return found.entry;
  const entry = scan.byPath.get(path);
  if (entry?.kind === 'shortcut') throw missing(`${shown} is a Drive shortcut; shortcuts are never followed`);
  if (entry !== undefined) throw missing(`${shown} is not a regular file`);
  throw missing(`the folder has no file ${shown}`);
}

/** Refuses a file Drive lists without a checksum (its bytes cannot be verified) or over the byte limit. */
function checkListed(session: Session, entry: Entry, maxBytes: number): void {
  const shown = session.safe.shownPath(entry.path, entry.id);
  if (entry.md5 === null && entry.sha256 === null) {
    const message = `Drive reports no content checksum for ${shown}; its bytes cannot be verified against the listing`;
    throw new SourceFailure('SOURCE_UNSUPPORTED', message, { fix: 'Upload the file again and sync again.' });
  }
  if (entry.size !== null && entry.size > maxBytes) {
    const message = `${shown} has ${entry.size} bytes (limit ${maxBytes})`;
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', message, { fix: 'Make the file smaller or split it.' });
  }
}

/**
 * The revision of a table file: the checksum its bytes were verified with (`matchesListing`), so `sha256:<hex>` when
 * the listing gives one, else `md5:<hex>`.
 */
export function tableFileRevision(entry: Pick<Entry, 'md5' | 'sha256'>): string {
  return entry.sha256 !== null ? `sha256:${entry.sha256}` : `md5:${entry.md5}`;
}

/**
 * The bytes the listing describes, and their revision. Only the bytes of the original listing are taken: newer
 * bytes a retry finds may come from a file that left the folder since it was listed, so they are SOURCE_CHANGED
 * (retryable), and the next scan lists the file again.
 */
export async function downloadListedFile(session: Session, entry: Entry, maxBytes: number, op: OperationContext) {
  checkListed(session, entry, maxBytes);
  const shown = session.safe.shownPath(entry.path, entry.id);
  const read = await downloadSettled(session.drive, op, entry, maxBytes, shown, session.settle);
  if (!read.settled || !matchesListing(entry, read.bytes)) {
    throw new SourceFailure('SOURCE_CHANGED', stillSaving(shown), { retryable: true, fix: STILL_SAVING_FIX });
  }
  return { bytes: read.bytes, revision: tableFileRevision(entry) };
}

async function readFound(session: Session, scan: Scan, request: ReadTableFileRequest, op: OperationContext) {
  checkNamed(session, request.path);
  const entry = fileAt(session, scan, request.path);

  const { bytes, revision } = await downloadListedFile(session, entry, request.maxBytes, op);
  return { kind: 'ready', path: request.path, bytes, revision } as const;
}

/** One table file of the scan's folder tree: its bytes, `missing`, or `error`. */
export async function readTableFile(
  session: Session,
  scan: Scan,
  request: ReadTableFileRequest,
  op: OperationContext,
): Promise<TableFileResult> {
  const { path } = request;
  try {
    return await readFound(session, scan, request, op);
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    const { code, message, fix, retryable, retryAfterMs } = error;
    const diagnostic = session.safe.diagnostic({ code, operation: 'readTableFile', message, fix, retryable });
    if (code === 'COLLECTION_TABLE_MISSING') return { kind: 'missing', path, diagnostic };
    return { kind: 'error', path, diagnostic, retryable, retryAfterMs };
  }
}
