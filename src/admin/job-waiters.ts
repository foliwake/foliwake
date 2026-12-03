// Waiting for the dashboard's jobs to end (src/admin/operations.ts): a stopping admin process
// waits until no preview or publication it accepted is running, those still queued included.

export class JobWaiters {
  readonly #waiters = new Set<() => void>();

  /** A job ended: every waiter checks again. */
  changed(): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const wake of waiters) wake();
  }

  /** Resolves once `idle()` holds; it is checked now and after every change. */
  async until(idle: () => boolean): Promise<void> {
    while (!idle()) await new Promise<void>((resolve) => this.#waiters.add(resolve));
  }
}
