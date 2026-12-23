// The caller's deadline on the S3 adapter's requests (StoreCallOptions in ./types.ts): the signal one attempt is sent
// with ends at the adapter's own timeout or at the deadline, whichever comes first; a throttled call starts no attempt
// and no wait after the deadline. A call stopped before an attempt was sent applied nothing.
import { StoreError } from './errors.js';

/** A call whose caller's deadline passed before an attempt was sent: nothing of it was applied. */
export function deadlineBeforeSend(op: string, key: string): StoreError {
  return new StoreError('unavailable', `${op} ${key}: the caller's deadline passed before the request was sent`);
}

/** Waits `ms`, or until `deadline` aborts: true when the wait ran to its end. */
export function pauseUntil(ms: number, deadline: AbortSignal | undefined): Promise<boolean> {
  if (deadline?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      deadline?.removeEventListener('abort', stop);
      resolve(true);
    }, ms);
    deadline?.addEventListener('abort', stop, { once: true });
  });
}

/** The signal one attempt is sent with, and what ends it once the attempt ended. */
export interface AttemptSignal {
  signal: AbortSignal;
  release(): void;
}

/**
 * The signal of one attempt: aborted after `timeoutMs`, or when `deadline` aborts. A ref'd timer (unlike
 * AbortSignal.timeout), so a pending request always settles, even when nothing else keeps the event loop alive.
 * `release()` clears the timer and the listener once the attempt ended.
 */
export function attemptSignal(timeoutMs: number, deadline: AbortSignal | undefined): AttemptSignal {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`timed out after ${timeoutMs} ms`, 'TimeoutError')),
    timeoutMs,
  );
  const atDeadline = () => controller.abort(new DOMException("the caller's deadline passed", 'TimeoutError'));
  deadline?.addEventListener('abort', atDeadline, { once: true });
  const release = () => {
    clearTimeout(timer);
    deadline?.removeEventListener('abort', atDeadline);
  };
  return { signal: controller.signal, release };
}

/** Why an aborted attempt ended: its own timeout, or the caller's deadline. */
export function abortReason(signal: AbortSignal, timeoutMs: number): string {
  const reason: unknown = signal.reason;
  return reason instanceof DOMException ? reason.message : `timed out after ${timeoutMs} ms`;
}

/** How a throttled request (429, not applied) is sent again: how often, and the first wait. */
export interface ThrottlePolicy {
  throttleRetries: number;
  throttleDelayMs: number;
  onBackoff(delay: number): void;
}

/**
 * Sends `attempt` until it answers other than 429 or the retries are spent, with a growing wait between; no attempt
 * and no wait goes past `deadline`. `counted` is told of each attempt sent.
 */
export async function sendUntilNotThrottled<T extends { status: number }>(
  policy: ThrottlePolicy,
  what: { op: string; key: string; deadline: AbortSignal | undefined },
  attempt: () => Promise<T>,
  counted: () => void,
): Promise<T> {
  for (let n = 0; ; n++) {
    if (what.deadline?.aborted) throw deadlineBeforeSend(what.op, what.key);
    counted();
    const res = await attempt();
    if (res.status !== 429 || n >= policy.throttleRetries) return res;
    const delay = policy.throttleDelayMs * 2 ** n * (1 + Math.random());
    policy.onBackoff(delay);
    if (!(await pauseUntil(delay, what.deadline))) throw deadlineBeforeSend(what.op, what.key);
  }
}
