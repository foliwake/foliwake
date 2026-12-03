// The facts one publisher is made of, shared by its steps: the store, the
// state database, the site, the clock and the record reader. No mutable maps: each step module keeps
// its own (receipts.ts, the index inputs, the precommit checks).
import type { PublisherDatabase } from './db.js';
import type { TrustedRecords } from './records.js';
import type { Store } from '../store/types.js';

export interface PublisherCore {
  readonly store: Store;
  readonly db: PublisherDatabase;
  readonly site: string;
  readonly now: () => Date;
  readonly ts: () => string;
  readonly nowMs: () => number;
  readonly readStoredRecord: (key: string) => Promise<unknown>;
  readonly readRecord: <K extends keyof TrustedRecords>(kind: K, key: string) => Promise<TrustedRecords[K]>;
}
