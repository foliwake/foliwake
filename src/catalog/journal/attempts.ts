// What one commit call may itself have written (docs/contracts/media-catalog.md §3.4): its create attempts of
// candidates (`U`) and its root writes that would commit a candidate of the caller's request (`M`). An attempt is
// added just before its write is sent and removed only by what proves it installed or committed nothing; while one is
// left, the call answers `submitted: maybe`. Another call's writes never enter these sets.
import type { Digest } from '../../shared/canonical.js';
import type { Submitted } from '../errors.js';
import { entryKey } from './keys.js';

/** A create-only send of a candidate: the key it went to and the digest of its bytes. */
export interface CreateAttempt {
  epoch: string;
  seq: number;
  digest: Digest;
}

/** A conditional root write committing the candidate `candidate` at `seq`. */
export interface RootAttempt {
  epoch: string;
  seq: number;
  candidate: Digest;
}

export class Attempts {
  readonly #creates = new Set<CreateAttempt>();
  readonly #roots = new Set<RootAttempt>();

  addCreate(epoch: string, seq: number, digest: Digest): CreateAttempt {
    const attempt = { epoch, seq, digest };
    this.#creates.add(attempt);
    return attempt;
  }

  addRoot(epoch: string, seq: number, candidate: Digest): RootAttempt {
    const attempt = { epoch, seq, candidate };
    this.#roots.add(attempt);
    return attempt;
  }

  /** Removes an attempt whose answer proves it applied nothing (`exists`, `unavailable`, `precondition_failed`). */
  drop(attempt: CreateAttempt | RootAttempt | null): void {
    if (attempt === null) return;
    this.#creates.delete(attempt as CreateAttempt);
    this.#roots.delete(attempt as RootAttempt);
  }

  /**
   * The committed chain at `epoch`, `seq` is known. An attempt of another candidate there is resolved: a create-only
   * key holds one object, and a root write over an older token can never apply. An attempt of the committed candidate
   * is resolved too: the caller's first record now answers.
   */
  committed(epoch: string, seq: number): void {
    const at = (attempt: { epoch: string; seq: number }) => attempt.epoch === epoch && attempt.seq === seq;
    for (const attempt of this.#creates) if (at(attempt)) this.#creates.delete(attempt);
    for (const attempt of this.#roots) if (at(attempt)) this.#roots.delete(attempt);
  }

  /** A read of the key at `epoch`, `seq` found other bytes, `digest`: no create attempt of other bytes landed there. */
  otherBytesAt(epoch: string, seq: number, digest: Digest): void {
    for (const attempt of this.#creates) {
      if (attempt.epoch === epoch && attempt.seq === seq && attempt.digest !== digest) this.#creates.delete(attempt);
    }
  }

  /** The keys of the unresolved attempts, each once, with the digests this call sent to them. */
  unresolved(): Map<string, { epoch: string; seq: number; digests: Set<Digest> }> {
    const keys = new Map<string, { epoch: string; seq: number; digests: Set<Digest> }>();
    const note = (epoch: string, seq: number, digest: Digest) => {
      const key = entryKey(epoch, seq);
      const found = keys.get(key) ?? { epoch, seq, digests: new Set<Digest>() };
      found.digests.add(digest);
      keys.set(key, found);
    };
    for (const attempt of this.#creates) note(attempt.epoch, attempt.seq, attempt.digest);
    for (const attempt of this.#roots) note(attempt.epoch, attempt.seq, attempt.candidate);
    return keys;
  }

  /** `maybe` while an attempt is unresolved: this call may itself have installed or committed an entry. */
  submitted(): Submitted {
    return this.#creates.size + this.#roots.size > 0 ? 'maybe' : false;
  }
}
