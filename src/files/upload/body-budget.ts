// The bytes of whole request bodies a server process holds at once for originals (originals.ts): an original is sent
// whole, up to ORIGINAL_MAX_BYTES, and its body stays in memory while it is received and checked (the check thread
// holds a copy, the decoder its own working memory). A request reserves its declared size before a byte of its body
// is read and gives it back when it ends, however it ends: stored, refused, cut off or timed out. When the budget is
// full the request is refused at once (503 with Retry-After); one larger than the whole budget is taken alone. The
// completion of a picture that came in parts reserves it in the same way, while it holds and checks the whole.
import type { DeclaredFile } from './declared.js';
import { isOriginal } from './originals.js';
import { UploadProblem } from './problems.js';

/** The default: two originals of the largest size, or many ordinary photographs, at once. */
export const ORIGINAL_BODIES_MAX_BYTES = 128 * 1024 * 1024;

/** How long a client waits before it asks again when the budget is full, in seconds. */
const RETRY_AFTER_S = 5;

export class BodyBudget {
  #held = 0;

  constructor(readonly maxBytes: number = ORIGINAL_BODIES_MAX_BYTES) {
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

const BUSY = () =>
  new UploadProblem(503, 'FILE_UPLOADS_BUSY', 'Other originals are being received and checked; ask again shortly.', {
    retryAfter: RETRY_AFTER_S,
  });

/** Runs `work` with the whole of `file` in the budget: a picture; every other file is bounded by the size of a part. */
export async function holdingBody<T>(bodies: BodyBudget, file: DeclaredFile, work: () => Promise<T>): Promise<T> {
  const release = isOriginal(file) ? bodies.reserve(file.bytes) : () => {};
  if (release === null) throw BUSY();
  try {
    return await work();
  } finally {
    release();
  }
}
