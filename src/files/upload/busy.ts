// How a client waits for a server that takes a request later: for which refusals, how long, and until it is stopped.
// The dashboard's own requests use it too, so nothing here may import from Node.

/** The answers of a server that took nothing of the request and will take it later. */
const BUSY_CODES: ReadonlySet<string> = new Set(['FILE_CHECK_BUSY', 'FILE_UPLOADS_BUSY', 'RATE_LIMITED', 'STORE_BUSY']);

/** A limit counts the requests of a minute, and every try sends its body again: so not at once. In seconds. */
const RATE_LIMIT_PAUSE_S = 15;

/**
 * How many seconds to wait before a request that was refused with this code is sent again, when the answer does not
 * say; null when the refusal does not pass by itself.
 */
export function busyPauseOf(code: string): number | null {
  if (!BUSY_CODES.has(code)) return null;
  return code === 'RATE_LIMITED' ? RATE_LIMIT_PAUSE_S : 5;
}

/** How long a client waits in all for a busy server or another caller's upload. */
export const waitOf = ({ maxWaitMs }: { maxWaitMs?: number }): number => maxWaitMs ?? 30 * 60 * 1000;

/** Waits; an abort ends the wait with its reason. */
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const end = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', end);
      resolve();
    }, ms);
    signal?.addEventListener('abort', end, { once: true });
  });
}
