// What ends one check: the caller's signal, or its time. Both arrive as one signal, which goes to the thread and to
// every read the check makes. The time is kept on a clock that only moves on, and the clock decides: a timer may fire
// late when the event loop is busy, so whoever takes a result asks `enforce` first.
import { CheckUnfinished } from './unfinished.js';

export class CheckLimit {
  readonly #controller = new AbortController();
  readonly #deadlineMs: number;
  readonly #endsAt: number;
  readonly #timer: NodeJS.Timeout;
  readonly #caller: AbortSignal | undefined;
  readonly #onCaller = (): void => this.stop(this.#caller?.reason);

  constructor(deadlineMs: number, caller?: AbortSignal) {
    this.#deadlineMs = deadlineMs;
    this.#endsAt = performance.now() + deadlineMs;
    this.#timer = setTimeout(() => this.#late(), deadlineMs);
    this.#caller = caller;
    if (caller?.aborted) this.#onCaller();
    else caller?.addEventListener('abort', this.#onCaller, { once: true });
  }

  /** Aborted when the check must end; its reason is what the caller gets. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  #late(): void {
    this.stop(new CheckUnfinished('FILE_CHECK_TIMEOUT', `the check did not end within ${this.#deadlineMs / 1000} s`));
  }

  /** Throws when the check is over its time or was stopped, whether or not the timer has fired. */
  enforce(): void {
    if (performance.now() >= this.#endsAt) this.#late();
    this.signal.throwIfAborted();
  }

  /** Ends the check and its reads; the first reason stays. */
  stop(reason: unknown): void {
    this.release();
    this.#controller.abort(reason);
  }

  /** The check is over: its time and its caller are not watched any more. */
  release(): void {
    clearTimeout(this.#timer);
    this.#caller?.removeEventListener('abort', this.#onCaller);
  }
}
