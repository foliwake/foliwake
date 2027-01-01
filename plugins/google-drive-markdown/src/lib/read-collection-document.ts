import { SourceFailure } from '@foliwake/google-docs/http';
import type { OperationContext, ReadTableFileRequest, TableFileResult } from 'foliwake/plugin-api';

import type { Scan } from './discovery.js';
import { downloadListedFile } from './read-table-file.js';
import { docItem } from './readers/doc-items.js';
import { readDocCollection } from './readers/doc-page.js';
import type { Session } from './session.js';

export function listCollectionDocuments(session: Session, scan: Scan, root: string): string[] {
  if (session.collectionDocumentRoot?.(root) !== root || scan.listedScope) {
    throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown collection root or incomplete scan');
  }
  const files = scan.collectionDocuments;
  if (!files || files.get(root)?.kind !== 'folder') {
    throw new SourceFailure('SOURCE_UNSUPPORTED', 'a collection root must be an existing Drive folder');
  }
  return [...files.values()]
    .filter((entry) => session.collectionDocumentRoot?.(entry.path) === root && entry.kind !== 'folder')
    .map((entry) => entry.path);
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
