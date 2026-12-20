// The rows of a raw table while it is read (moved out of table.ts): the row limit, the bytes the table will keep and
// cancellation are checked as rows arrive, so no read holds more than its limits.
import { TabularError } from '../errors.js';
import type { RawRow, TableLimits } from './table.js';

/** Rows between two checks of cancellation. */
export const CHECKPOINT_ROWS = 1_000;

function tooLarge(message: string): TabularError {
  return new TabularError('COLLECTION_TOO_LARGE', message);
}

/**
 * The rows of a raw table as they are read: the row limit and the bytes the table will keep are checked before a
 * row is appended, and cancellation every CHECKPOINT_ROWS rows. Nothing past a limit is ever held.
 */
export class RowSink {
  readonly rows: RawRow[] = [];
  private bytes = 0;

  constructor(
    readonly limits: TableLimits,
    private readonly signal: AbortSignal | undefined,
  ) {}

  /** Counts kept text that is not a row (headers, columns). */
  charge(value: unknown): void {
    this.bytes += JSON.stringify(value).length;
    this.checkBytes();
  }

  /** Before a row is parsed: the row limit, and cancellation every CHECKPOINT_ROWS rows. */
  checkRoom(next: number): void {
    if (next > this.limits.maxRows) throw tooLarge(`more than ${this.limits.maxRows} rows`);
    if (next % CHECKPOINT_ROWS === 0) this.signal?.throwIfAborted();
  }

  add(row: RawRow): void {
    if (this.rows.length >= this.limits.maxRows) throw tooLarge(`more than ${this.limits.maxRows} rows`);
    this.bytes += JSON.stringify(row).length + 1;
    this.checkBytes();
    this.rows.push(row);
    if (this.rows.length % CHECKPOINT_ROWS === 0) this.signal?.throwIfAborted();
  }

  // UTF-16 units of JSON text are a lower bound of its UTF-8 bytes; tableBytes measures the exact size at the end.
  private checkBytes(): void {
    if (this.bytes > this.limits.maxTableBytes) {
      throw tooLarge(`the columns read hold more than ${this.limits.maxTableBytes} bytes`);
    }
  }
}
