// Reads of a value that changes on the server, in order: only the answer to the latest read is shown, and an
// older answer that arrives late is ignored. Each read gives two promises:
// - `answered`: its own request is done (shown, ignored or failed). The poll loop waits for this one only.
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
  answered: Promise<void>;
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

  /** Fetches; true when this read settles by itself (its answer was shown, or it failed). */
  async function answer(mine: number): Promise<boolean> {
    let value: T;
    try {
      value = await fetch();
    } catch {
      return true; // A failed read keeps what was shown; the next one tries again.
    }
    if (mine !== issued) return false;
    show(value);
    return true;
  }

  function read(): ReadHandle {
    const mine = ++issued;
    const replacement = deferred<Promise<void>>();
    const replaced = replacement.promise.then((next) => next);
    const own = answer(mine);
    const settled = Promise.race([own.then((done) => (done ? undefined : replaced)), replaced]);
    previous?.resolve(settled);
    previous = replacement;
    return { answered: own.then(() => undefined), settled };
  }

  return { read, invalidate: () => void (issued += 1) };
}
