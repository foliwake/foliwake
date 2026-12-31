// The whole checks of large indexed files in this process (context.ts isLarge). Such a check takes minutes, so no
// request waits for it: an upload starts it, it reads the object from the store and runs to its end whether or not
// anybody asks again, and its only lasting result is the validation receipt. Nothing else is stored: no progress, no
// lease and no refusal. So after a restart nothing runs and nothing is known, the next upload request of the file
// starts the check again, and a second process may repeat a check with the same result.
//
// One check per file (storage, hash, size, format), and one at a time: it has a thread of its own, apart from the pool
// of the small files (check-pool/pool.ts). What ended without a receipt is remembered here for a while, so that a
// question that reaches this process learns why.
import type { CheckRun } from '../check-format.js';
import { CheckPool } from '../check-pool/pool.js';
import { CheckUnfinished } from '../check-pool/unfinished.js';
import type { FileSite } from './context.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { hasReceipt, writeReceipt } from './receipts.js';
import { type KnownBytes, type LargeProblem, checkLarge, inCheckTime } from './stored.js';

/** How many ended checks are remembered, and for how long. */
const RESULTS_KEPT = 100;
const RESULT_KEPT_MS = 10 * 60 * 1000;

/** The code of a check that ended without a verdict: it says nothing about the file. */
export const CHECK_UNFINISHED = 'CHECK_UNFINISHED';

/**
 * What this process knows of a file's check: it runs, it refused the file, or it ended without a verdict. A refusal is
 * of the object that was stored then (`revision`).
 */
export type KnownCheck =
  | { status: 'verifying' }
  | { status: 'refused'; refusal: Refusal; revision: string | null }
  | ({ status: 'unverified' } & Refusal);

type CheckedSite = Pick<FileSite, 'store' | 'storage'>;

/** What the upload steps use of the checks. */
export interface LargeChecking {
  /** Starts the check of a stored file, or joins the one that runs; `busy`: another file is being checked. */
  start(site: CheckedSite, file: DeclaredFile, bytes: KnownBytes): 'verifying' | 'busy';
  /** What is known of the file's check here; null: nothing. Ask it before the receipt is read. */
  known(site: CheckedSite, file: DeclaredFile): KnownCheck | null;
}

export interface LargeChecksOptions {
  /** The pool of the large checks; default: one of its own, with one thread. */
  pool?: Pick<CheckPool, 'check' | 'close'>;
  /** The time of one check; default: by the size of the file. */
  deadlineMs?: number;
  now?(): number;
  /** Told why a check ended without a verdict, for the server's log. */
  onUnfinished?(error: unknown): void;
}

type Ended = { at: number; result: KnownCheck };

const keyOf = ({ storage }: CheckedSite, file: DeclaredFile): string =>
  JSON.stringify([storage, file.sha256, file.bytes, file.format.ext]);

function unfinished(error: unknown): KnownCheck {
  const why = error instanceof CheckUnfinished ? error.message : "the site's store could not be read or written";
  const message = `The check of the whole file did not finish: ${why}. This says nothing about the file; add it again.`;
  return { status: 'unverified', code: CHECK_UNFINISHED, message };
}

/**
 * The object checked and its receipt written and read back; why the file is refused, or null. All of it has
 * one time. What was given up may still end later: it begins nothing more, and a receipt that arrives then is a true
 * one, since it is written after a check that passed.
 */
const verify = (site: CheckedSite, file: DeclaredFile, run: CheckRun, bytes: KnownBytes) =>
  inCheckTime(file, run, (signal) => verifyUntil(site, file, { ...run, signal }, bytes));

async function verifyUntil(
  { store }: CheckedSite,
  file: DeclaredFile,
  run: CheckRun,
  bytes: KnownBytes,
): Promise<LargeProblem | null> {
  const problem = await checkLarge(store, file, run, bytes);
  run.signal?.throwIfAborted();
  if (problem) return problem;
  await writeReceipt(store, file);
  run.signal?.throwIfAborted();
  if (!(await hasReceipt(store, file))) throw new Error(`no receipt of ${file.key} after it was written`);
  return null;
}

export class LargeChecks implements LargeChecking {
  readonly #pool: Pick<CheckPool, 'check' | 'close'>;
  readonly #deadlineMs: number | undefined;
  readonly #now: () => number;
  readonly #onUnfinished: (error: unknown) => void;
  /** The key of the check that runs. */
  #running: string | null = null;
  /** Aborted when the server stops: ends the check that runs or waits, and no other one starts. */
  readonly #stop = new AbortController();
  /** Ended checks without a receipt, the oldest first. */
  readonly #ended = new Map<string, Ended>();

  constructor(options: LargeChecksOptions = {}) {
    this.#pool = options.pool ?? new CheckPool({ threads: 1 });
    this.#deadlineMs = options.deadlineMs;
    this.#now = options.now ?? Date.now;
    this.#onUnfinished = options.onUnfinished ?? (() => {});
  }

  start(site: CheckedSite, file: DeclaredFile, bytes: KnownBytes): 'verifying' | 'busy' {
    const key = keyOf(site, file);
    if (this.#running === key) return 'verifying';
    // What was found of an object that is gone says nothing of the one that was written now.
    if (bytes === 'written-now') this.#ended.delete(key);
    if (this.#running !== null || this.#stop.signal.aborted) return 'busy';
    this.#running = key;
    this.#ended.delete(key);
    void this.#run(key, site, file, bytes);
    return 'verifying';
  }

  known(site: CheckedSite, file: DeclaredFile): KnownCheck | null {
    const key = keyOf(site, file);
    if (this.#running === key) return { status: 'verifying' };
    this.#forgetOld();
    return this.#ended.get(key)?.result ?? null;
  }

  /** The server stops: ends the check that runs or waits, without a verdict, and its thread. No check starts after. */
  async close(): Promise<void> {
    this.#stop.abort(new CheckUnfinished('FILE_CHECK_FAILED', 'the server stopped'));
    await this.#pool.close();
  }

  // `wait`: one check is started at a time, so it waits at most until the thread of an ended one is gone.
  async #run(key: string, site: CheckedSite, file: DeclaredFile, bytes: KnownBytes): Promise<void> {
    const { signal } = this.#stop;
    const run: CheckRun = { pool: this.#pool, whenBusy: 'wait', signal, deadlineMs: this.#deadlineMs };
    try {
      const refused = await verify(site, file, run, bytes);
      if (refused) this.#remember(key, { status: 'refused', ...refused });
    } catch (error) {
      this.#remember(key, unfinished(error));
      this.#onUnfinished(error);
    } finally {
      this.#running = null;
    }
  }

  #remember(key: string, result: KnownCheck): void {
    this.#ended.set(key, { at: this.#now(), result });
    this.#forgetOld();
  }

  #forgetOld(): void {
    for (const [key, { at }] of this.#ended) {
      const isKept = this.#ended.size <= RESULTS_KEPT && this.#now() - at < RESULT_KEPT_MS;
      if (isKept) return;
      this.#ended.delete(key);
    }
  }
}
