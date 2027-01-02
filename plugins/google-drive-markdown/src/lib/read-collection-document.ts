import { SourceFailure } from '@foliwake/google-docs/http';
import type {
  CollectionDocumentItem,
  OperationContext,
  ReadTableFileRequest,
  TableFileResult,
} from 'foliwake/plugin-api';

import type { Scan } from './discovery.js';
import { downloadListedFile } from './read-table-file.js';
import type { Entry } from './tree.js';
import { docItem } from './readers/doc-items.js';
import { readDocCollection } from './readers/doc-page.js';
import type { Session } from './session.js';

/** What tells that a listed document changed: a Markdown file's checksum, a native document's Drive version. */
function fingerprintOf({ id, kind, sha256, size, revision }: Entry): string | null {
  if (kind === 'page') return sha256 === null ? null : `sha256:${sha256}:${size}:${id}`;
  return kind === 'doc' && revision !== null ? `doc:${id}:${revision}` : null;
}

/** Every file below `root` in the scan of the whole folder. */
export function listCollectionDocuments(session: Session, scan: Scan, root: string): CollectionDocumentItem[] {
  if (session.collectionDocumentRoot?.(root) !== root || scan.listedScope) {
    throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown collection root or incomplete scan');
  }
  const problem = scan.documentProblems?.get(root);
  if (problem) throw problem;
  const files = scan.collectionDocuments;
  if (!files || files.get(root)?.kind !== 'folder') {
    const shown = session.safe.shownPath(root);
    throw new SourceFailure('SOURCE_ITEM_MISSING', `there is no Drive folder ${shown} for a collection's documents`);
  }
  return [...files.values()]
    .filter((entry) => session.collectionDocumentRoot?.(entry.path) === root && entry.kind !== 'folder')
    .map((entry) => ({ path: entry.path, fingerprint: fingerprintOf(entry) }));
}

/** Reads the listed Markdown or the opt-in representation of a native Docs collection document. */
export async function readCollectionDocument(
  session: Session,
  scan: Scan,
  request: ReadTableFileRequest,
  op: OperationContext,
): Promise<TableFileResult> {
  const { path } = request;
  try {
    const entry = scan.collectionDocuments?.get(path);
    if (scan.listedScope || !session.collectionDocumentRoot?.(path) || !entry) {
      throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown collection document path');
    }
    if (entry.kind === 'page') {
      return { kind: 'ready', path, ...(await downloadListedFile(session, entry, request.maxBytes, op)) };
    }
    if (entry.kind === 'doc') {
      const item = docItem(session, entry, 0);
      if (item.problem) throw new SourceFailure(item.problem.code, item.problem.message, { fix: item.problem.fix });
      return { kind: 'ready', path, ...(await readDocCollection(session, item, request.maxBytes, op)) };
    }
    throw new SourceFailure(
      'SOURCE_UNSUPPORTED',
      `${session.safe.shownPath(path)}: expected a Markdown file or a native Google Doc with "docs: read"`,
    );
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    const { code, message, fix, retryable, retryAfterMs } = error;
    const diagnostic = session.safe.diagnostic({ code, operation: 'readTableFile', message, fix, retryable });
    return { kind: 'error', path, diagnostic, retryable, retryAfterMs };
  }
}
