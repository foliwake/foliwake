// One question to a disk, how much of it is free, shared by all who come before it is answered. It has one time of its
// own from the moment it was asked, whoever waits for it or leaves. Who leaves takes his handlers with him, so a disk
// that never answers gathers nothing.

/** A disk that does not say for so long how much is free has no room to give. */
export const DISK_ANSWERS_MS = 10_000;

interface Waiter {
  resolve(free: number): void;
  reject(error: unknown): void;
}

export class DiskQuestion {
  readonly #waiters = new Set<Waiter>();
  #isSilent = false;

  /** Asks. `answered`: the disk answered after all, in time or late, so the next one may ask again. */
  constructor(freeBytes: () => Promise<number>, answered: () => void) {
    const timer = setTimeout(() => {
      this.#isSilent = true;
      this.#tell((waiter) => waiter.resolve(0));
    }, DISK_ANSWERS_MS);
    const settled = (tell: (waiter: Waiter) => void) => {
      clearTimeout(timer);
      answered();
      this.#tell(tell);
    };
    freeBytes().then(
      (free) => settled((waiter) => waiter.resolve(free)),
      (error: unknown) => settled((waiter) => waiter.reject(error)),
    );
  }

  #tell(tell: (waiter: Waiter) => void): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    waiters.forEach(tell);
  }

  /** What is free; nothing once the time of the question is over. Rejects at once when `signal` is aborted. */
  free(signal: AbortSignal): Promise<number> {
    if (this.#isSilent) return Promise.resolve(0);
    return new Promise((resolve, reject) => {
      const leave = () => {
        this.#waiters.delete(waiter);
        reject(signal.reason as Error);
      };
      const stay = () => signal.removeEventListener('abort', leave);
      const waiter: Waiter = {
        resolve: (free) => (stay(), resolve(free)),
        reject: (error) => (stay(), reject(error as Error)),
      };
      if (signal.aborted) return leave();
      this.#waiters.add(waiter);
      signal.addEventListener('abort', leave, { once: true });
    });
  }
}
