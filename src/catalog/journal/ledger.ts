// What one commit call has established (docs/contracts/media-catalog.md §3.4), kept in one place for the whole call:
// the first record of its request id, and the settlement of its own attempts. Both are written only when an entry
// that is authenticated as committed is applied (by a catch-up, a cold replay, readiness, a bootstrap that follows
// another writer, or the call's own root write), and nothing removes them: a replay dropped later, a deadline, a halt
// or the reconciliation cannot lose them. Every exit of the call reads them.
import { Attempts } from './attempts.js';
import type { Replay } from './replay.js';
import type { CatalogEntry, CatalogRequest, RequestRecord } from './types.js';

export class Ledger {
  readonly attempts = new Attempts();
  #record: RequestRecord | null = null;

  constructor(private readonly request: CatalogRequest) {}

  /**
   * `entry`, authenticated as committed, was applied to `replay`. A first record of the caller's id it makes is kept
   * before the attempts at its sequence are settled, so no later failure separates the two.
   */
  committed(entry: CatalogEntry, replay: Replay): void {
    const { id } = this.request;
    if (entry.request.id === id) this.#record ??= replay.request(id) ?? null;
    this.attempts.committed(entry.epoch, entry.seq);
  }

  /** A valid entry with `digest` was read at the key of `epoch`, `seq`: no create of other bytes landed there. */
  read(epoch: string, seq: number, digest: CatalogEntry['request']['payload']): void {
    this.attempts.otherBytesAt(epoch, seq, digest);
  }

  /** The caller's first record, once established. */
  get record(): RequestRecord | null {
    return this.#record;
  }
}
