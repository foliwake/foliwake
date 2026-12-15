// How a client waits for the server's whole check of a large indexed file (large-checks.ts): it asks the `check` batch,
// which starts nothing, until the file is accepted or refused, the server says that the check ended without a verdict,
// or the client's own time is over. `unverified` without a code claims nothing: the question may have reached another
// process than the one that checks, or one that was restarted, so the client goes on asking.
import { largeCheckDeadlineMs } from '../limits.js';
import type { CheckAnswer } from './batch.js';
import { type UploadClientOptions, UploadClientError, call, isLost, sleep, unexpectedAnswer } from './client-http.js';

/** Seconds between two questions when the server does not say. */
const POLL_S = 5;
/** More than the check itself may take: another large file may be checked first, and the thread may start late. */
const EXTRA_WAIT_MS = 5 * 60 * 1000;

/** The time a client gives the check: one moment that ends requests, answers and pauses alike. */
export interface CheckWait {
  until: number;
}

/** Begins the wait for the check of a file of `bytes` bytes: its own time, whatever the upload took. */
export const checkWaitOf = (options: UploadClientOptions, bytes: number): CheckWait => ({
  until: Date.now() + (options.maxCheckMs ?? largeCheckDeadlineMs(bytes) + EXTRA_WAIT_MS),
});

const waitOver = () =>
  new UploadClientError(
    409,
    'FILE_CHECK_WAIT_TIMEOUT',
    'The file is stored, but the server has not accepted it yet. Run the same command again: nothing is sent twice.',
  );

/**
 * Runs requests within the wait. When its time is over, the requests are aborted and the wait ends, also when the
 * server has stopped answering; an answer that comes later does not count, whatever it says.
 */
export async function within<T>(wait: CheckWait, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const over = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    const end = (): void => {
      reject(waitOver());
      over.abort();
    };
    timer = setTimeout(end, Math.max(0, wait.until - Date.now()));
  });
  try {
    const result = await Promise.race([work(over.signal), ended]);
    if (Date.now() >= wait.until) throw waitOver(); // a busy process may hear the answer before the timer
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** Waits before the next question; throws when the time for the check would be over by then. */
export async function pauseForCheck(options: UploadClientOptions, wait: CheckWait, retryAfter = POLL_S) {
  const pause = options.pollMs ?? retryAfter * 1000;
  if (Date.now() + pause >= wait.until) throw waitOver();
  await sleep(pause);
}

type Declared = { sha256: string; bytes: number; ext: string };

const STATUSES: readonly unknown[] = ['present', 'missing', 'verifying', 'unverified', 'refused'];

async function askOnce(
  options: UploadClientOptions,
  { sha256, bytes, ext }: Declared,
  { until, signal }: CheckWait & { signal: AbortSignal },
): Promise<CheckAnswer> {
  const url = `${options.origin}/api/sites/${encodeURIComponent(options.site)}/files/batch`;
  const body = JSON.stringify({ operation: 'check', objects: [{ sha256, bytes, ext }] });
  const headers = { 'content-type': 'application/json' };
  const { objects } = await call(options, url, { method: 'POST', headers, body, signal }, until);
  const answer = Array.isArray(objects) ? (objects[0] as CheckAnswer | null | undefined) : undefined;
  if (answer?.sha256 !== sha256 || !STATUSES.includes(answer.status)) {
    throw unexpectedAnswer(200, 'without saying how the file stands');
  }
  return answer;
}

// A question that failed on its way says nothing about the check: the next one may reach the server.
const isPassing = (error: unknown): boolean =>
  isLost(error) || (error instanceof UploadClientError && error.status === 429);

async function ask(options: UploadClientOptions, file: Declared, wait: CheckWait): Promise<CheckAnswer> {
  try {
    return await within(wait, (signal) => askOnce(options, file, { ...wait, signal }));
  } catch (error) {
    if (!isPassing(error)) throw error;
    return { sha256: file.sha256, status: 'unverified' };
  }
}

/** Waits until the server accepted the stored file; throws its refusal, an unfinished check or the end of the wait. */
export async function awaitCheck(options: UploadClientOptions, file: Declared, wait: CheckWait): Promise<void> {
  for (;;) {
    const answer = await ask(options, file, wait);
    if (answer.status === 'present') return;
    if (answer.status === 'refused') throw new UploadClientError(422, answer.code, answer.message);
    if (answer.status === 'missing') {
      throw new UploadClientError(404, 'FILE_NOT_STORED', "The site's store does not hold the file any more.");
    }
    if (answer.status === 'unverified' && answer.code === 'CHECK_UNFINISHED') {
      throw new UploadClientError(503, answer.code, answer.message ?? 'The check did not finish; try again.');
    }
    await pauseForCheck(options, wait, 'retryAfter' in answer ? answer.retryAfter : undefined);
  }
}
