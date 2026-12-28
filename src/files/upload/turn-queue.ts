// The one queue for turns in the upload steps: the changes of a session's folder, its completions, the admission to the
// disk. One step of a key runs at a time, first come first served. Requests come from clients, so they are bounded,
// and one that gives up leaves the queue at once: whatever it held while it waited goes back with it.
import { type InTurn, turns } from '../../shared/turns.js';

const NEVER = new AbortController().signal;

interface Queue {
  inTurn: InTurn;
  /** The requests that have or await their turn. */
  requests: number;
  /** These and the clean-ups: the queue is kept while there are any. */
  users: number;
}

export class TurnQueue {
  readonly #queues = new Map<string, Queue>();
  readonly #atOnce: number;
  readonly #busy: () => Error;

  /** `atOnce`: how many requests of one key may have or await their turn; `busy`: what one more is told. */
  constructor(atOnce: number, busy: () => Error) {
    this.#atOnce = atOnce;
    this.#busy = busy;
  }

  /** Runs `step` of a request in its turn. `signal`: nobody waits for it any more; then it never runs. */
  async request<T>(key: string, signal: AbortSignal | undefined, step: () => Promise<T>): Promise<T> {
    const queue = this.#queueOf(key);
    if (queue.requests >= this.#atOnce) throw this.#busy();
    queue.requests += 1;
    try {
      return await this.#run(key, queue, signal ?? NEVER, step);
    } finally {
      queue.requests -= 1;
    }
  }

  /**
   * Runs `step` in its turn, whatever waits: what follows from a request that had its turn (its part put in place, its
   * files removed). It is never refused, since each request brings only so many.
   */
  async following<T>(key: string, step: () => Promise<T>, signal: AbortSignal = NEVER): Promise<T> {
    return this.#run(key, this.#queueOf(key), signal, step);
  }

  #queueOf(key: string): Queue {
    const known = this.#queues.get(key);
    if (known !== undefined) return known;
    const queue = { inTurn: turns(1), requests: 0, users: 0 };
    this.#queues.set(key, queue);
    return queue;
  }

  async #run<T>(key: string, queue: Queue, signal: AbortSignal, step: () => Promise<T>): Promise<T> {
    queue.users += 1;
    try {
      return await queue.inTurn(signal, step);
    } finally {
      queue.users -= 1;
      if (queue.users === 0) this.#queues.delete(key);
    }
  }
}
