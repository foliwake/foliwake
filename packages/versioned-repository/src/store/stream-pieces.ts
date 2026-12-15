// Reading a store's stream so that an abort ends the read at once, whatever the store does with a signal: the stream is
// cancelled, which settles the read that waits and frees what the stream holds (a request, a buffer).

/**
 * The stream's pieces in order. When `signal` aborts, also while a piece is awaited, the stream is cancelled and the
 * signal's reason is thrown. A reader that stops early cancels the stream too.
 */
export async function* piecesOf(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  // Not awaited: a cancel settles the waiting read at once, even when the stream's own clean-up takes long.
  const cancel = (): void => void reader.cancel(signal?.reason).catch(() => {});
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
  }
}
