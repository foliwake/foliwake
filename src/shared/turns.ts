// Work that holds much memory, a few at a time and first come first served.

/** Runs `work` when it has its turn; one whose `signal` is aborted before leaves the queue, and `work` never runs. */
export type InTurn = <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>;

/** Turns of their own: at most `atOnce` works of this one run together. */
export function turns(atOnce: number): InTurn {
  const waiting = new Set<() => void>();
  let running = 0;

  /** Resolves when it is this one's turn, which is then counted as running. */
  const myTurn = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const leave = () => {
        waiting.delete(start);
        reject(signal.reason as Error);
      };
      const start = () => {
        signal.removeEventListener('abort', leave);
        resolve();
      };
      waiting.add(start);
      signal.addEventListener('abort', leave, { once: true });
    });

  /** The turn passes to the one that waits longest, or is free again. */
  const passOn = () => {
    const [start] = waiting;
    if (start === undefined) return void (running -= 1);
    waiting.delete(start);
    start();
  };

  return async (signal, work) => {
    signal.throwIfAborted();
    if (running >= atOnce) await myTurn(signal);
    else running += 1;
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      passOn();
    }
  };
}
