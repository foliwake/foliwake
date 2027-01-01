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

/** A Sheet tab a site's collection names (SessionContext `tables`): a source-relative path, and a tab or the first. */
export interface TableName {
  path: string;
  /** The tab's name; null: the first tab. */
  tab: string | null;
}

/** One column a collection reads: a header text; a localized one reads every `<column>.<language>` header. */
export interface TableColumn {
  column: string;
  localized: boolean;
}

/**
 * Reading a Sheet tab (`capabilities.tables`, 2026-12-21; structured-content.md §5.6). The plugin reads the header
 * row and, of the data, only the columns `headers` name (plugin helpers `sheetColumnIndexes`), all under one
 * stability check, and refuses a grid larger than the limits before it reads any data.
 */
export interface ReadTableRequest extends TableName {
  /** The scan the tab is read in: the plugin finds the Sheet in that scan's own listing only. */
  scanId: string;
  headers: TableColumn[];
  /** Data rows the grid may have (it may have one row more: the header). */
  maxRows: number;
  /** Grid rows times the columns read, at most. */
  maxCells: number;
}

/**
 * One cell's effective value (a formula's calculated value), typed: `number` with its displayed text; `date` and
 * `datetime` are serial numbers of a cell with a date or date-time number format; `error` a formula error.
 */
export type SheetCell =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number; text: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'date'; value: number }
  | { kind: 'datetime'; value: number }
  | { kind: 'error' };

/** The typed table `sheet-table/1` of a tab: the engine maps, normalizes and validates it. */
export interface SheetTable {
  schema: 'sheet-table/1';
  tab: string;
  /** The spreadsheet's time zone (CLDR). */
  timeZone: string;
  /** The grid's row and column counts. */
  rows: number;
  columns: number;
  /** Row 1, one text per column ("" for an empty cell), at most 256. */
  headers: string[];
  /** The columns read (0-based, ascending): their cells from row 2 on; cells past the end are empty (null). */
  data: { column: number; cells: (SheetCell | null)[] }[];
}

export type TableResult =
  | { kind: 'ready'; path: string; tab: string | null; table: SheetTable; revision: string | null }
  /** The source's listing has no Sheet at this path, or the Sheet has no such tab. */
  | { kind: 'missing'; path: string; tab: string | null; diagnostic: SourceDiagnostic }
  | {
      kind: 'error';
      path: string;
      tab: string | null;
      diagnostic: SourceDiagnostic;
      retryable: boolean;
      retryAfterMs: number | null;
    };

/** One document of a collection root as the scan lists it. */
export interface CollectionDocumentItem {
  /** Source-relative, below the root. */
  path: string;
  /**
   * Covers everything `readCollectionDocument` reads for it: while it is equal to the one listed for the selected
   * snapshot, the engine keeps those bytes and does not read the document. Null: read at every sync.
   */
  fingerprint: string | null;
}

/**
 * The optional table methods. A session without `readTableFile` reads no table files, and one without `readTable`
 * no Sheets: a collection of the live code that names one fails the sync.
 */
export interface TableReading {
  /**
   * Every file below `root`, a root that `SessionContext.collectionDocumentRoot` gave, in this scan of the whole
   * source. Throws a coded error when the root is not a folder spelled exactly so.
   */
  listCollectionDocuments?(scanId: string, root: string, op: OperationContext): Promise<CollectionDocumentItem[]>;
  /** Reads a listed document: UTF-8 Markdown with a revision. Several are read at once (`concurrentReads`). */
  readCollectionDocument?(request: ReadTableFileRequest, op: OperationContext): Promise<TableFileResult>;
  readTableFile?(request: ReadTableFileRequest, op: OperationContext): Promise<TableFileResult>;
  readTable?(request: ReadTableRequest, op: OperationContext): Promise<TableResult>;
}
