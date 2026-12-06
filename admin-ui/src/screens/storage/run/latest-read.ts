// Reads of a value that changes on the server, in order: only the answer to the latest read is shown, and an
// older answer that arrives late is ignored. Each read gives two promises:
// - `answered`: its own request is done (shown, ignored or failed); true when it reached the server. The poll
//   loop waits for this one only.
// - `settled`: what was shown is at least as new as this read. It settles with the read's own answer once
//   shown, or as soon as the read that replaced it settles, even if its own request never answers. A Stop or
//   Resume waits for this one before it lets go of its button.

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

export interface ReadHandle {
  /** True when the request reached the server, false when it failed. */
  answered: Promise<boolean>;
  settled: Promise<void>;
}

export interface LatestReads {
  read: () => ReadHandle;
  /** Ignores every read still on its way (a change is about to be sent); the next read replaces them. */
  invalidate: () => void;
}

export function latestReads<T>(fetch: () => Promise<T>, show: (value: T) => void): LatestReads {
  let issued = 0;
  let previous: Deferred<Promise<void>> | null = null;

  /** Fetches; `settles`: this read settles by itself (its answer was shown, or it failed). */
  async function answer(mine: number): Promise<{ settles: boolean; reached: boolean }> {
    let value: T;
    try {
      value = await fetch();
    } catch {
      return { settles: true, reached: false }; // What was shown stays; the next read tries again.
    }
    if (mine !== issued) return { settles: false, reached: true };
    show(value);
    return { settles: true, reached: true };
  }

  function read(): ReadHandle {
    const mine = ++issued;
    const replacement = deferred<Promise<void>>();
    const replaced = replacement.promise.then((next) => next);
    const own = answer(mine);
    const settled = Promise.race([own.then((done) => (done.settles ? undefined : replaced)), replaced]);
    previous?.resolve(settled);
    previous = replacement;
    return { answered: own.then((done) => done.reached), settled };
  }

  return { read, invalidate: () => void (issued += 1) };
}

/** The longest pause between reads of a poll after failures in a row. */
export const MAX_BACKOFF_MS = 60_000;

/** The pause before a poll's next read: `delay`, doubled for each failure in a row, at most a minute. */
export function pollDelay(delay: number, failures: number): number {
  return Math.min(MAX_BACKOFF_MS, delay * 2 ** Math.min(failures, 16));
}
