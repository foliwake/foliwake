// The bytes of files a server process holds whole at once, whatever they are and whoever sends them: a body sent whole,
// while it is received, checked and stored; a file that came in parts, while its completion checks it; a stored object
// without a receipt, while it is checked. What a store keeps in memory while it sends an object counts too (a local
// folder reads an object of one row whole). What a check needs beside the file (a copy on its thread, the memory of a
// decoder) is not counted. A step reserves the bytes before it reads one of them and gives them back when it ends,
// however it ends: stored, refused, cut off or timed out. One larger than the whole budget is taken alone.
//
// A request that brings bytes is refused at once when the budget is full (503 with Retry-After): its body waits at the
// client. The check of a stored object waits for room: one batch may name more such objects than fit at once.
import { unlessAborted } from '../../shared/idle-watch.js';
import { bytesToCheck } from '../byte-reader.js';
import type { DeclaredFile } from './declared.js';
import { isOriginal } from './originals.js';
import { uploadsBusy } from './problems.js';

/** The default: two pictures of the largest size, eight files of a part's size, or many ordinary photographs. */
export const BODIES_MAX_BYTES = 128 * 1024 * 1024;

export class BodyBudget {
  #held = 0;
  /** Told when bytes were given back. */
  readonly #waiting = new Set<() => void>();

  constructor(readonly maxBytes: number = BODIES_MAX_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('a body budget is a positive size');
  }

  /** The bytes reserved now. */
  get heldBytes(): number {
    return this.#held;
  }

  /** Reserves `bytes`; the release (callable more than once), or null when the budget cannot hold them now. */
  reserve(bytes: number): (() => void) | null {
    const fits = bytes === 0 || this.#held === 0 || this.#held + bytes <= this.maxBytes;
    if (!fits) return null;
    this.#held += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held -= bytes;
      for (const look of [...this.#waiting]) look();
    };
  }

  /** Reserves `bytes` once there is room; the signal ends the wait. The release, as of `reserve`. */
  async reserveWhenFree(bytes: number, signal: AbortSignal): Promise<() => void> {
    for (;;) {
      signal.throwIfAborted();
      const release = this.reserve(bytes);
      if (release !== null) return release;
      await this.#change(signal);
    }
  }

  /** Until bytes are given back. */
  async #change(signal: AbortSignal): Promise<void> {
    let look = () => {};
    const changed = new Promise<void>((resolve) => (look = resolve));
    this.#waiting.add(look);
    try {
      await unlessAborted(changed, signal);
    } finally {
      this.#waiting.delete(look);
    }
  }
}

/** What the check of a file holds of it at once: a picture is decoded from all its bytes, on the check thread. */
export const heldByCheck = (file: DeclaredFile): number =>
  isOriginal(file) ? file.bytes : bytesToCheck(file.format, file.bytes);

const BUSY = () => uploadsBusy('Other files are being received and checked; ask again shortly.');

/**
 * Runs `work`, which holds `bytes` of a file at once, with these bytes in the budget. `work` has to end in its time
 * (step-time.ts): until then no other file has them.
 */
export async function holdingBody<T>(bodies: BodyBudget, bytes: number, work: () => Promise<T>): Promise<T> {
  const release = bodies.reserve(bytes);
  if (release === null) throw BUSY();
  try {
    return await work();
  } finally {
    release();
  }
}
