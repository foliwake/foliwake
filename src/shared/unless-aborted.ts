// Waiting for work that may never settle, such as a read of a store that ignores its signal.

/** `work`, or the reason of `signal` once it is aborted, whether `work` ever settles or not. */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    const settled = () => signal.removeEventListener('abort', stop);
    work.then(resolve, reject).finally(settled);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}
