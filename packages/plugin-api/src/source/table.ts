// Reading the table files a site's collections name (docs/contracts/structured-content.md §5.4, content-source
// plugin contract §4.2): one optional method of a SourceSession (plugin API v1, additive). The engine parses the
// bytes, maps and normalizes them; the plugin only answers whether its own listing holds the file, and its bytes.
import type { SourceDiagnostic } from './diagnostics.js';
import type { OperationContext } from './operation.js';

export interface ReadTableFileRequest {
  /** The scan the file is read in: the plugin answers from that scan's listing only. */
  scanId: string;
  /** A source-relative posix path, one of SessionContext `tableFiles`. Never an upstream ID or an address. */
  path: string;
  /** The largest size the engine accepts; a larger file is `SOURCE_LIMIT_EXCEEDED`, refused before it is read. */
  maxBytes: number;
}

export type TableFileResult =
  | { kind: 'ready'; path: string; bytes: Uint8Array; revision: string | null }
  /** The source's listing has no regular file at this path (also: a folder, a link, outside the root). */
  | { kind: 'missing'; path: string; diagnostic: SourceDiagnostic }
  | { kind: 'error'; path: string; diagnostic: SourceDiagnostic; retryable: boolean; retryAfterMs: number | null };

/** The optional table method. A session without it reads no table files: a collection that names it fails. */
export interface TableReading {
  readTableFile?(request: ReadTableFileRequest, op: OperationContext): Promise<TableFileResult>;
}
