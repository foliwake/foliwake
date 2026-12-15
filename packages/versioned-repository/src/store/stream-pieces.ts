// Reading a store's stream so that an abort ends the read, whatever the store does with a signal: the stream is
// cancelled, which settles the read that waits, and the reading ends only when the stream has let go of what it holds
// (a request, a buffer). So whoever waits for the end may count the read as gone; who must hear of the abort earlier
// listens to the signal.

/**
 * The stream's pieces in order. When `signal` aborts, also while a piece is awaited, the stream is cancelled and the
 * signal's reason is thrown once the cancellation has finished; a cancellation that fails changes nothing. A reader
 * that stops early cancels the stream too. The stream is unlocked at the end.
 */
export async function* piecesOf(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  let cancelled: Promise<void> | undefined; // the first one: a second cancel would not wait for the stream's clean-up
  const cancel = (): void => {
    cancelled ??= reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted(); // a cancelled stream reads as one that ended
      if (done) return;
      yield value;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    await cancelled;
    reader.releaseLock();
  }
}
