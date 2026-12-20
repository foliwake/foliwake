// A session: what the engine calls on one configured source during a sync or a connection check.
// The required methods check the connection, scan, list, and read pages and media; the optional
// view methods (view.ts) read one item without a scan.
import type { SourceDiagnostic } from './diagnostics.js';
import type { OperationContext } from './operation.js';
import type { MediaResult, PageResult, ReadMediaRequest, ReadPageRequest } from './page.js';
import type { ItemBatch, ScanHandle, ScanScope } from './scan.js';
import type { TableReading } from './table.js';
import type { ItemReading } from './view.js';

/**
 * The optional `readItem` and `openMedia` (view.ts) let an author view one document without a scan;
 * the optional `statItem` tells whether it changed since the last sync. The optional `readTableFile` (table.ts)
 * reads a table file a collection names.
 */
export interface SourceSession extends ItemReading, TableReading {
  checkConnection(op: OperationContext): Promise<ConnectionResult>;
  beginScan(scope: ScanScope, op: OperationContext): Promise<ScanHandle>;
  listItems(scanId: string, cursor: string | null, op: OperationContext): Promise<ItemBatch>;
  readPage(request: ReadPageRequest, op: OperationContext): Promise<PageResult>;
  readMedia(request: ReadMediaRequest, op: OperationContext): Promise<MediaResult>;
  /** Idempotent. */
  close(): Promise<void>;
}

export interface ConnectionResult {
  ok: boolean;
  target: string;
  revision: string | null;
  /** As ScanHandle.binding; a check never changes the accepted binding. */
  binding: string | null;
  diagnostics: SourceDiagnostic[];
}
