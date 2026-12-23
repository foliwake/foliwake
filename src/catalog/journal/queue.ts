// One queue per catalog of a process (docs/contracts/media-catalog.md §5): its reads, statuses and commits run one
// after the other, so the replayed state has one owner. A commit that has not reached the front by its ordinary
// deadline is removed from the queue: it is answered at once and its work never runs.
import type { Clock } from './clock.js';

/** When a queued call expires, and what it answers then instead of running. */
export interface Expiry {
  at: number;
  clock: Clock;
  answer: () => Error;
}

export class Queue {
  #tail: Promise<void> = Promise.resolve();

  /** Runs `work` after everything queued before it; with `expiry`, never after its time. */
  run<T>(work: () => Promise<T>, expiry?: Expiry): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = expiry === undefined ? undefined : setTimeout(expire, Math.max(0, expiry.at - expiry.clock.now()));
      function expire(): void {
        if (settled) return;
        settled = true;
        reject(expiry!.answer());
      }
      this.#tail = this.#tail.then(async () => {
        clearTimeout(timer);
        if (settled) return;
        if (expiry !== undefined && expiry.clock.now() >= expiry.at) return expire();
        settled = true;
        try {
          resolve(await work());
        } catch (error) {
          reject(error);
        }
      });
    });
  }
}
