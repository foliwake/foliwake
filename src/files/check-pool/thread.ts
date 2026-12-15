// One thread of the check pool (pool.ts): started for its first check, kept for the next ones, and ended whenever a
// check gives no verdict. Ending the thread is the only way to stop a check that is busy in one long call, so the
// deadline and an abort both do that; the next check starts a new thread.
import { Worker } from 'node:worker_threads';

import type { ByteSource } from '../byte-source.js';
import type { FileCheck } from '../kinds.js';
import type { CheckLimit } from './limit.js';
import type { FromThread, ToThread } from './messages.js';
import { CheckUnfinished } from './unfinished.js';

/** The heap of one thread: one block of records as objects takes far less. Over it the thread ends, not the engine. */
const HEAP_MB = 256;

/** The check of one whole file. */
export interface ThreadCheck {
  /** The format's extension, with the dot. */
  ext: string;
  label: string;
  /** Read only while the check runs; each read gets the check's signal. */
  source: ByteSource;
  /**
   * Reads that belong to the check but need no thread (an object hashed first): run when the check starts, within its
   * time. A verdict ends the check there; null goes on to the thread.
   */
  before?: ((signal: AbortSignal) => Promise<FileCheck | null>) | undefined;
  /** Called as the check reads on: how far into the file it is. */
  onProgress?: ((readBytes: number, size: number) => void) | undefined;
}

const ended = (how: string, cause?: unknown) =>
  new CheckUnfinished('FILE_CHECK_FAILED', `the check ended without a result (${how})`, { cause });

/** Answers the thread's requests for bytes; a window is filled once and transferred, so it is held once. */
async function serveRead(worker: Worker, check: ThreadCheck, asked: ReadRequest, signal: AbortSignal): Promise<void> {
  const bytes = new Uint8Array(asked.length);
  await check.source.readInto(asked.offset, bytes, signal);
  const answer: ToThread = { type: 'bytes', bytes };
  worker.postMessage(answer, [bytes.buffer]);
}

type ReadRequest = Extract<FromThread, { type: 'read' }>;

/** One check on one thread, from its first message to its verdict. */
class Conversation {
  /** The read being served; settled when none is. It never rejects: its failure ends the check. */
  reading: Promise<void> = Promise.resolve();
  #furthest = 0;

  constructor(
    private readonly worker: Worker,
    private readonly check: ThreadCheck,
    private readonly limit: CheckLimit,
  ) {}

  /** The verdict, or the reason there is none. Leaves no listener behind. */
  verdict(): Promise<FileCheck> {
    const { worker, check, limit } = this;
    return new Promise((resolve, reject) => {
      const end = (settle: () => void): void => {
        limit.signal.removeEventListener('abort', onStop);
        worker.off('message', onMessage).off('error', onError).off('exit', onExit);
        settle();
      };
      const fail = (error: unknown): void => end(() => reject(error));
      const onStop = (): void => fail(limit.signal.reason);
      const onError = (error: unknown): void => fail(ended(error instanceof Error ? error.message : 'error', error));
      const onExit = (): void => fail(ended('its thread stopped'));
      const onMessage = (message: FromThread): void => {
        try {
          limit.enforce(); // before the message counts: a verdict may arrive ahead of a timer that is late
        } catch (error) {
          return fail(error);
        }
        if (message.type === 'verdict') return end(() => resolve(message.checked));
        if (message.type === 'failed') return fail(ended(message.message));
        this.#serve(message, fail);
      };
      limit.signal.addEventListener('abort', onStop, { once: true });
      worker.on('message', onMessage).on('error', onError).on('exit', onExit);
      const { ext, label, source } = check;
      worker.postMessage({ type: 'check', ext, label, size: source.size } satisfies ToThread);
    });
  }

  #serve(asked: ReadRequest, fail: (error: unknown) => void): void {
    this.reading = serveRead(this.worker, this.check, asked, this.limit.signal).catch(fail);
    this.#furthest = Math.max(this.#furthest, asked.offset + asked.length);
    this.check.onProgress?.(this.#furthest, this.check.source.size);
  }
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

  /**
   * The verdict on one file; one check at a time. It settles only when nothing of the check is left: without a verdict
   * its reads are cancelled and its thread is gone. (Who waits for the verdict hears of a stop at once: pool.ts.)
   */
  async run(check: ThreadCheck, limit: CheckLimit): Promise<FileCheck> {
    const early = check.before ? await check.before(limit.signal) : null;
    limit.enforce();
    if (early !== null) return early;
    const worker = this.#worker ?? this.#start();
    worker.ref(); // the engine stays up for a check that runs, never for an idle thread
    const conversation = new Conversation(worker, check, limit);
    try {
      const checked = await conversation.verdict();
      worker.unref();
      return checked;
    } catch (error) {
      limit.stop(error); // cancels a read that is still waiting
      await Promise.all([this.stop(), conversation.reading]);
      throw error;
    }
  }

  /** Ends the thread; answers once it is gone. */
  async stop(): Promise<void> {
    const worker = this.#worker;
    this.#worker = null;
    await worker?.terminate();
  }
}
