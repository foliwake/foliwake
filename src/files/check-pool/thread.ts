// One thread of the check pool (pool.ts): started for its first check, kept for the next ones, and ended whenever a
// check gives no verdict. Ending the thread is the only way to stop a check that is busy in one long call, so the
// deadline and an abort both do that; the next check starts a new thread.
import { Worker } from 'node:worker_threads';

import type { ByteSource } from '../byte-source.js';
import type { FileCheck } from '../kinds.js';
import type { FromThread, ToThread } from './messages.js';
import { CheckUnfinished } from './unfinished.js';

/** The heap of one thread: one block of records as objects takes far less. Over it the thread ends, not the engine. */
const HEAP_MB = 256;

/** The check of one whole file. */
export interface ThreadCheck {
  /** The format's extension, with the dot. */
  ext: string;
  label: string;
  /** Read only while the check runs. */
  source: ByteSource;
  signal?: AbortSignal | undefined;
  /** Called as the check reads on: how far into the file it is. */
  onProgress?: ((readBytes: number, size: number) => void) | undefined;
}

const abortError = (signal: AbortSignal): unknown => signal.reason ?? new Error('the check was aborted');
const ended = (how: string, cause?: unknown) =>
  new CheckUnfinished('FILE_CHECK_FAILED', `the check ended without a result (${how})`, { cause });

/** Answers the thread's requests for bytes; a window is filled once and transferred, so it is held once. */
async function serveRead(worker: Worker, check: ThreadCheck, offset: number, length: number): Promise<void> {
  const bytes = new Uint8Array(length);
  await check.source.readInto(offset, bytes);
  const answer: ToThread = { type: 'bytes', bytes };
  worker.postMessage(answer, [bytes.buffer]);
}

/** Runs one check on a thread: its verdict, or the reason there is none. Leaves no listener behind. */
function verdictOf(worker: Worker, check: ThreadCheck, deadlineMs: number): Promise<FileCheck> {
  return new Promise((resolve, reject) => {
    let furthest = 0;
    const end = (settle: () => void): void => {
      clearTimeout(timer);
      check.signal?.removeEventListener('abort', onAbort);
      worker.off('message', onMessage).off('error', onError).off('exit', onExit);
      settle();
    };
    const fail = (error: unknown): void => end(() => reject(error));
    const onAbort = (): void => fail(abortError(check.signal as AbortSignal));
    const onError = (error: unknown): void => fail(ended(error instanceof Error ? error.message : 'error', error));
    const onExit = (): void => fail(ended('its thread stopped'));
    const onMessage = (message: FromThread): void => {
      if (message.type === 'verdict') return end(() => resolve(message.checked));
      if (message.type === 'failed') return fail(ended(message.message));
      serveRead(worker, check, message.offset, message.length).catch(fail);
      furthest = Math.max(furthest, message.offset + message.length);
      check.onProgress?.(furthest, check.source.size);
    };
    const late = `the check did not end within ${deadlineMs / 1000} s`;
    const timer = setTimeout(() => fail(new CheckUnfinished('FILE_CHECK_TIMEOUT', late)), deadlineMs);
    check.signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', onMessage).on('error', onError).on('exit', onExit);
    const { ext, label, source } = check;
    worker.postMessage({ type: 'check', ext, label, size: source.size } satisfies ToThread);
  });
}

export class CheckThread {
  #worker: Worker | null = null;

  constructor(private readonly script: URL) {}

  // No environment: the thread reads hostile files and needs none of the engine's secrets.
  #start(): Worker {
    const worker = new Worker(this.script, {
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: HEAP_MB },
    });
    const forget = (): void => {
      if (this.#worker === worker) this.#worker = null;
    };
    worker.on('error', forget).on('exit', forget); // an idle thread that fails is replaced, never an uncaught error
    this.#worker = worker;
    return worker;
  }

  /** The verdict on one file; one check at a time. Without a verdict it throws, and the caller ends the thread. */
  async run(check: ThreadCheck, deadlineMs: number): Promise<FileCheck> {
    check.signal?.throwIfAborted();
    const worker = this.#worker ?? this.#start();
    worker.ref(); // the engine stays up for a check that runs, never for an idle thread
    const checked = await verdictOf(worker, check, deadlineMs);
    worker.unref();
    return checked;
  }

  /** Ends the thread; answers once it is gone. */
  async stop(): Promise<void> {
    const worker = this.#worker;
    this.#worker = null;
    await worker?.terminate();
  }
}
