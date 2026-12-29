// Reads one object of the bucket from its first byte to its last, whatever its size, and goes on where it was when the
// connection breaks. Its size and hash are those of the bytes that came.
import { createHash } from 'node:crypto';

import { piecesOf } from '@foliwake/versioned-repository/store';

import { IdleWatch } from '../../../shared/idle-watch.js';
import { watchedPieces } from '../../../shared/watched-pieces.js';
import type { Store } from '../../../store/types.js';
import { DataBackupError } from '../data-files.js';
import { TakerFailed } from './bucket-failure.js';
import { type Patience, mayTryAgain } from './patience.js';

const IDLE_MS = 120_000;

export interface ReadRequest {
  store: Store;
  object: string;
  patience: Patience;
  /** Takes each piece, in order; the next one is read when it is done. */
  take?: (piece: Uint8Array) => Promise<void>;
  idleMs?: number;
}

export interface ReadResult {
  bytes: number;
  sha256: string;
}

class ObjectReading {
  readonly #hash = createHash('sha256');
  #at = 0;
  #total: number | null = null;
  #version: string | null = null;

  constructor(private readonly request: ReadRequest) {}

  get at(): number {
    return this.#at;
  }

  get isDone(): boolean {
    return this.#total !== null && this.#at === this.#total;
  }

  result(): ReadResult {
    return { bytes: this.#at, sha256: this.#hash.digest('hex') };
  }

  /** The rest of the object, as far as it comes. */
  async goOn(): Promise<void> {
    const { patience, idleMs = IDLE_MS } = this.request;
    const watch = new IdleWatch(patience.signal, idleMs);
    const late = () => new Error('nothing came any more');
    let skip = 0;
    const open = async () => {
      const opened = await this.#open(watch.signal);
      skip = opened.skip;
      return piecesOf(opened.stream, watch.signal);
    };
    for await (const piece of watchedPieces(open, watch, late)) {
      const isNew = piece.subarray(skip);
      skip -= piece.length - isNew.length;
      if (isNew.length > 0) await this.#take(isNew);
    }
    if (!this.isDone) throw new Error('the object ended too early');
  }

  async #open(signal: AbortSignal): Promise<{ stream: ReadableStream<Uint8Array>; skip: number }> {
    const { store, object } = this.request;
    const range = this.#at > 0 ? { range: `bytes=${this.#at}-` } : {};
    const answer = await store.getStream!(object, { ...range, signal });
    if (answer.status !== 'ok') throw new DataBackupError(`${object} is not in the bucket.`);
    // A service that does not know ranges sends all of it again.
    const skip = answer.contentRange === null ? this.#at : 0;
    this.#check(answer.size + this.#at - skip, answer.token);
    return { stream: answer.stream, skip };
  }

  #check(total: number, version: string | null): void {
    const isFirst = this.#total === null;
    this.#total ??= total;
    this.#version ??= version;
    if (isFirst || (this.#total === total && this.#version === version)) return;
    throw new DataBackupError(`${this.request.object} changed in the bucket while it was read.`);
  }

  async #take(piece: Uint8Array): Promise<void> {
    if (this.#at + piece.length > this.#total!) throw new DataBackupError('The bucket sent more than the object has.');
    try {
      await this.request.take?.(piece);
    } catch (error) {
      throw new TakerFailed(error);
    }
    this.#hash.update(piece);
    this.#at += piece.length;
  }
}

/** Reads all of the object. `TakerFailed`: the one who takes the pieces failed, and why. */
export async function readObject(request: ReadRequest): Promise<ReadResult> {
  const reading = new ObjectReading(request);
  for (let tried = 1; !reading.isDone; tried++) {
    const before = reading.at;
    try {
      await reading.goOn();
    } catch (error) {
      if (error instanceof TakerFailed) throw error;
      // What came counts: a long read over a bad line may break often.
      if (reading.at > before) tried = 1;
      if (!(await mayTryAgain(tried, error, request.patience))) throw error;
    }
  }
  return reading.result();
}
