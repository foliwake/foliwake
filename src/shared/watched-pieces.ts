// The pieces of a file that comes over a network, as long as something comes: each wait for the next one is watched
// (idle-watch.ts), and the time a reader takes for a piece counts for nobody. Whatever ends the reading lets go of the
// source.
import type { IdleWatch } from './idle-watch.js';

type Pieces = AsyncGenerator<Uint8Array>;

/** Opens the file and passes its pieces on. `late`: the reason of the end when nothing comes for the idle time. */
export async function* watchedPieces(
  open: () => Promise<Pieces>,
  watch: IdleWatch,
  late: () => Error,
): AsyncGenerator<Uint8Array> {
  const pieces = await watch.during(open, late);
  try {
    for (;;) {
      const next = await watch.during(() => pieces.next(), late);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    // Not waited for: a source that ignores its signal may never settle.
    pieces.return(undefined).catch(() => {});
  }
}
