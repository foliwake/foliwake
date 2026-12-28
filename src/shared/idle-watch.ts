// The one limit of work that waits for others while it holds a place others want: each wait of it is watched here, so
// it ends when the one who asked is gone, or when nothing moved for the idle time. That holds also for work that never
// settles, such as a read of a store that ignores its signal: it is left behind, and the place is free again.

/** `work`, or the reason of `signal` once it is aborted, whether `work` ever settles or not. */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    const settled = () => signal.removeEventListener('abort', stop);
    work.then(resolve, reject).finally(settled);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

export class IdleWatch {
  /** Aborted when the work has to end: with the reason of `gone`, or of the wait in which nothing moved. */
  readonly signal: AbortSignal;
  readonly #idle = new AbortController();
  readonly #idleMs: number;
  #late: (() => Error) | null = null;
  #timer: NodeJS.Timeout | undefined;

  constructor(gone: AbortSignal, idleMs: number) {
    this.signal = AbortSignal.any([gone, this.#idle.signal]);
    this.#idleMs = idleMs;
  }

  /**
   * Waits for `work`, begun by the call; `late`: the reason when nothing moves for the idle time. One wait at a time:
   * there is never a moment with two limits, nor one of a wait with none.
   */
  async during<T>(begin: () => Promise<T>, late: () => Error): Promise<T> {
    if (this.#late !== null) throw new Error('two waits of one work at once');
    this.signal.throwIfAborted();
    this.#late = late;
    this.moved();
    try {
      return await unlessAborted(begin(), this.signal);
    } finally {
      this.#late = null;
      clearTimeout(this.#timer);
    }
  }

  /** Something came of the wait, though it is not over: its time begins again. */
  readonly moved = (): void => {
    clearTimeout(this.#timer);
    const late = this.#late;
    if (late !== null) this.#timer = setTimeout(() => this.#idle.abort(late()), this.#idleMs);
  };
}
