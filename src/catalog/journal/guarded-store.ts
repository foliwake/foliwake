// The only way the catalog reaches its store (docs/contracts/media-catalog.md §5). Every operation goes through
// here: damaged bytes the store reports (StoreError 'integrity', from any operation, a write included) and every
// record that does not hold (it does not parse, is not canonical, or is not the entry or `epoch.json` it must be:
// `entry` and `marker` run the one parser of each) stop the reader at once, through its `fail`; and once the reader
// is stopped, every write is refused before it reaches the store. The catalog writes create-only only.
import { StoreError } from '../../store/errors.js';
import type { Digest } from '../../shared/canonical.js';
import type { GetResult, Store } from '../../store/types.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { checkStoredEntry } from './chain.js';
import { EPOCH_KEY, entryKey } from './keys.js';
import { checkEpochRecord } from './markers.js';
import { JSON_TYPE, type StoredRecord, getChecked, readStored } from './stored.js';
import type { CatalogEntry, CatalogScope, EpochRecord } from './types.js';

/** What the guard needs of the reader: the stop, and whether it happened. */
export interface Stopper {
  fail(failure: CatalogIntegrityError): CatalogIntegrityError;
  readonly failure: CatalogIntegrityError | null;
}

export class GuardedStore {
  readonly #raw: Store;
  readonly #stopper: Stopper;

  constructor(raw: Store, stopper: Stopper) {
    this.#raw = raw;
    this.#stopper = stopper;
  }

  /** Stops the reader with `failure` (the first one wins) and returns the failure that stopped it. */
  fail(failure: CatalogIntegrityError): CatalogIntegrityError {
    return this.#stopper.fail(failure);
  }

  get failure(): CatalogIntegrityError | null {
    return this.#stopper.failure;
  }

  /** Runs `operation`; damage it reports, in any form, stops the reader first and is thrown as integrity. */
  async #guarded<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof CatalogIntegrityError) throw this.fail(error);
      if (error instanceof StoreError && error.kind === 'integrity') {
        throw this.fail(new CatalogIntegrityError(`the store holds damaged bytes (${error.message})`));
      }
      throw error;
    }
  }

  /** The raw object (the chain readers parse and check it themselves; damaged bytes still stop the reader). */
  get(key: string): Promise<GetResult> {
    return this.#guarded(() => getChecked(this.#raw, key));
  }

  /** The record at `key`, parsed and checked as canonical JSON; null when missing. */
  read(key: string): Promise<StoredRecord | null> {
    return this.#guarded(() => readStored(this.#raw, key));
  }

  /** Refused once the reader is stopped: nothing is written to a journal found damaged. */
  #requireRunning(): void {
    const { failure } = this.#stopper;
    if (failure) throw failure;
  }

  putCreateOnly(key: string, bytes: Uint8Array) {
    this.#requireRunning();
    return this.#guarded(() => this.#raw.putCreateOnly(key, bytes, JSON_TYPE));
  }

  /**
   * The entry stored at `epoch` and `seq`, through the one parser of stored entries (chain.ts checkStoredEntry), with
   * the digest of its bytes; null when missing. A record that is not that entry stops the reader.
   */
  entry(epoch: string, seq: number): Promise<{ entry: CatalogEntry; digest: Digest } | null> {
    return this.#guarded(async () => {
      const stored = await readStored(this.#raw, entryKey(epoch, seq));
      if (stored === null) return null;
      checkStoredEntry(stored.record, epoch, seq);
      return { entry: stored.record, digest: stored.digest };
    });
  }

  /** `epoch.json`, through its one parser (markers.ts checkEpochRecord), with its digest; null when missing. */
  marker(scope: CatalogScope): Promise<{ epoch: EpochRecord; digest: Digest } | null> {
    return this.#guarded(async () => {
      const stored = await readStored(this.#raw, EPOCH_KEY);
      return stored === null ? null : { epoch: checkEpochRecord(stored.record, scope), digest: stored.digest };
    });
  }
}
