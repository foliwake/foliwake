// The bytes of files a server process holds whole at once, whatever they are and whoever sends them. A body sent whole
// stays in memory while it is received, checked and stored (the check thread holds a copy, a decoder its own working
// memory): a file up to the size of a part, a picture up to ORIGINAL_MAX_BYTES. The completion of a file that came in
// parts holds what its check reads at once. A request reserves these bytes before it reads one of them and gives them
// back when it ends, however it ends: stored, refused, cut off or timed out. When the budget is full the request is
// refused at once (503 with Retry-After); one larger than the whole budget is taken alone.
import { uploadsBusy } from './problems.js';

/** The default: two pictures of the largest size, eight files of a part's size, or many ordinary photographs. */
export const BODIES_MAX_BYTES = 128 * 1024 * 1024;

export class BodyBudget {
  #held = 0;

  constructor(readonly maxBytes: number = BODIES_MAX_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('a body budget is a positive size');
  }

  /** The bytes reserved now. */
  get heldBytes(): number {
    return this.#held;
  }

  /** Reserves `bytes`; the release (callable more than once), or null when the budget cannot hold them now. */
  reserve(bytes: number): (() => void) | null {
    const fits = this.#held === 0 || this.#held + bytes <= this.maxBytes;
    if (!fits) return null;
    this.#held += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held -= bytes;
    };
  }
}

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
