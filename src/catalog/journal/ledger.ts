// What one commit call has established (docs/contracts/media-catalog.md §3.4), kept in one place for the whole call:
// the first record of its request id, and the settlement of its own attempts. The record is taken once: from the
// state the process had authenticated when the call took the queue, or from the first entry of the caller's id that
// is applied while the call runs, as an entry authenticated as committed (a catch-up, a cold replay as it applies,
// readiness, a bootstrap that follows another writer, the founding root, the call's own root write). Nothing removes
// it: a replay dropped later, a deadline, a halt or the reconciliation cannot lose it. Every exit of the call (its
// answer, CATALOG_BUSY, a halt, the reconciliation) reads it here, and nowhere else.
import type { Digest } from '../../shared/canonical.js';
import { type CommitAnswer, answerOfRecord } from './answers.js';
import type { AdmittedRequest } from './admission.js';
import { Attempts } from './attempts.js';
import type { Replay } from './replay.js';
import type { CatalogEntry, RequestRecord } from './types.js';

export class Ledger {
  readonly attempts = new Attempts();
  #record: RequestRecord | null;

  /** A ledger for `admitted`, holding what `memory` (the process's authenticated state, if any) already knows. */
  constructor(
    private readonly admitted: AdmittedRequest,
    memory: Replay | null,
  ) {
    this.#record = memory?.request(admitted.request.id) ?? null;
  }

  /**
   * `entry`, authenticated as committed, was applied to `replay`. A first record of the caller's id it makes is kept
   * before the attempts at its sequence are settled, so no later failure separates the two.
   */
  committed(entry: CatalogEntry, replay: Replay): void {
    const { id } = this.admitted.request;
    if (entry.request.id === id) this.#record ??= replay.request(id) ?? null;
    this.attempts.committed(entry.epoch, entry.seq);
  }

  /** A valid entry with `digest` was read at the key of `epoch`, `seq`: no create of other bytes landed there. */
  read(epoch: string, seq: number, digest: Digest): void {
    this.attempts.otherBytesAt(epoch, seq, digest);
  }

  /** Whether the caller's first record is established. */
  get established(): boolean {
    return this.#record !== null;
  }

  /** The answer the caller's first record gives (CATALOG_REQUEST_REUSED is thrown); null until it is established. */
  answer(): CommitAnswer | null {
    return this.#record === null ? null : answerOfRecord(this.#record, this.admitted);
  }
}
