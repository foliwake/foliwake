// The whole checks of `stream` formats (check-format.ts), off the engine's main thread: one small pool per process. A
// file comes from anybody who may upload, and one block of it can take seconds in a single call, so the check never
// runs where requests are answered. The pool bounds what checks take together:
//   - CHECK_THREADS run at once; an upload never takes the last one, so uploads cannot hold up a sync or a publish;
//   - an upload waits only while fewer than QUEUED_UPLOADS wait (it may hold its body), else FILE_CHECK_BUSY, which
//     the client asks again after; a sync, a preview, a publish and a command wait their turn and hold no bytes;
//   - CHECK_DEADLINE_MS from the moment a check starts, and the caller's signal, waiting or running.
// Everything a check reads from a store is read while it runs, under one signal for its time and its caller (limit.ts).
// A check without a verdict is an error (CheckUnfinished, the signal's reason, or the failed read), never a pass; its
// thread is replaced, and the next check waits until the old one is gone and its read is cancelled, so reads that stall
// do not pile up. A store that never ends a cancelled read is waited for DRAIN_MS: then one read is left behind.
//
// A large file of the store has a pool of its own with one thread (upload/large-checks.ts): its check takes minutes and
// must hold up neither the small uploads nor a sync here.
//
// Memory per running check: two windows of 4 MiB in the thread and one on its way to it (byte-source.ts), plus what
// one block of the file takes as objects, in a heap of at most 256 MiB (thread.ts).
import type { FileCheck } from '../kinds.js';
import { CheckLimit } from './limit.js';
import { CheckThread, type ThreadCheck } from './thread.js';
import { CheckUnfinished } from './unfinished.js';

export const CHECK_THREADS = 2;
export const QUEUED_UPLOADS = 8;
/** Three times the slowest 64 MiB file measured, for a server slower or busier than a laptop. */
export const CHECK_DEADLINE_MS = 180_000;
/** A store that does not end a cancelled read for so long is not waited for any more. */
export const DRAIN_MS = 30_000;
/** An idle thread is ended after this long. */
const IDLE_MS = 30_000;

/** One file to check, and what happens when the pool is full: `refuse` (an upload) or `wait`. */
export interface PoolCheck extends ThreadCheck {
  whenBusy: 'refuse' | 'wait';
  /** Ends the check, waiting or running, with the signal's reason. */
  signal?: AbortSignal | undefined;
  /** The time of this check; default: the pool's. */
  deadlineMs?: number | undefined;
}

export interface PoolOptions {
  threads?: number;
  queuedUploads?: number;
  deadlineMs?: number;
  /** How long an ended check may take to let go of its reads; then its thread serves the next one all the same. */
  drainMs?: number;
  /** The thread's script (tests put one that hangs or crashes here). */
  script?: URL;
}

interface Job {
  check: PoolCheck;
  resolve(checked: FileCheck): void;
  reject(error: unknown): void;
  /** Leaves the queue when its signal aborts; not heard any more once it runs (its limit hears the signal then). */
  leave(): void;
}

const isUpload = (job: Job): boolean => job.check.whenBusy === 'refuse';
const uploadsIn = (jobs: Iterable<Job>): number => [...jobs].filter(isUpload).length;

const busy = () => new CheckUnfinished('FILE_CHECK_BUSY', 'Other files are being checked; ask again in a few seconds.');

const closed = () => new CheckUnfinished('FILE_CHECK_FAILED', 'the checks were stopped');

/** Rejects with the reason of the limit's signal once it is aborted; never settles otherwise. */
function stopped({ signal }: CheckLimit): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** Settles with `work`, however it ends, or after `ms`. */
async function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const over = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  const ended = work.then(
    () => {},
    () => {},
  );
  await Promise.race([ended, over]);
  clearTimeout(timer);
}

export class CheckPool {
  readonly #threads: number;
  readonly #queuedUploads: number;
  readonly #deadlineMs: number;
  readonly #drainMs: number;
  readonly #all: readonly CheckThread[];
  readonly #free: CheckThread[];
  readonly #running = new Map<Job, CheckLimit>();
  #queue: Job[] = [];
  #idle: NodeJS.Timeout | undefined;

  constructor(options: PoolOptions = {}) {
    this.#threads = options.threads ?? CHECK_THREADS;
    this.#queuedUploads = options.queuedUploads ?? QUEUED_UPLOADS;
    this.#deadlineMs = options.deadlineMs ?? CHECK_DEADLINE_MS;
    this.#drainMs = options.drainMs ?? DRAIN_MS;
    const script = options.script ?? new URL('./worker.js', import.meta.url);
    this.#all = Array.from({ length: this.#threads }, () => new CheckThread(script));
    this.#free = [...this.#all];
  }

  /** The verdict on a whole file. Rejects without one: no room, too long, aborted, a failed thread or read. */
  check(check: PoolCheck): Promise<FileCheck> {
    const { signal } = check;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const leave = (): void => {
        this.#queue = this.#queue.filter((each) => each !== job);
        reject(signal?.reason);
      };
      const job: Job = { check, resolve, reject, leave };
      const isFull = isUpload(job) && !this.#mayStart(job) && uploadsIn(this.#queue) >= this.#queuedUploads;
      if (isFull) return reject(busy());
      signal?.addEventListener('abort', leave, { once: true });
      this.#queue.push(job);
      this.#startNext();
    });
  }

  /** Ends every thread; a check that runs or waits fails. The pool starts new threads when it is asked again. */
  async close(): Promise<void> {
    clearTimeout(this.#idle);
    for (const job of this.#queue.splice(0)) {
      job.check.signal?.removeEventListener('abort', job.leave);
      job.reject(closed());
    }
    for (const limit of this.#running.values()) limit.stop(closed());
    await Promise.all(this.#all.map((thread) => thread.stop()));
  }

  #mayStart(job: Job): boolean {
    if (this.#free.length === 0) return false;
    return !isUpload(job) || uploadsIn(this.#running.keys()) < Math.max(1, this.#threads - 1);
  }

  #startNext(): void {
    for (;;) {
      const job = this.#queue.find((each) => this.#mayStart(each));
      if (job === undefined) return;
      this.#queue = this.#queue.filter((each) => each !== job);
      job.check.signal?.removeEventListener('abort', job.leave);
      void this.#run(this.#free.pop() as CheckThread, job);
    }
  }

  // The caller hears of a stop at once; the thread is free again only when nothing of the check is left (thread.ts).
  async #run(thread: CheckThread, job: Job): Promise<void> {
    clearTimeout(this.#idle);
    const limit = new CheckLimit(job.check.deadlineMs ?? this.#deadlineMs, job.check.signal);
    this.#running.set(job, limit);
    const work = thread.run(job.check, limit);
    await Promise.race([work, stopped(limit)]).then(job.resolve, job.reject);
    await settledWithin(work, this.#drainMs);
    limit.release();
    this.#running.delete(job);
    this.#free.push(thread);
    this.#startNext();
    if (this.#running.size === 0) this.#idle = setTimeout(() => void this.close(), IDLE_MS).unref();
  }
}

let shared: CheckPool | undefined;

/** The pool of this process. */
export function checkPool(): CheckPool {
  shared ??= new CheckPool();
  return shared;
}
