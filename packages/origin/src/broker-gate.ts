// Delivery's word to the broker that it has admitted an answer's body. A transport between them may read
// ahead (Workers RPC pumps a stream on its own), so the broker must not read a body from its store until
// delivery asks for it: the read's admission comes first (store/types.ts), and an object it refuses is never
// read. The word travels on a second byte stream, from delivery to the broker: one byte means "send the body";
// the stream's end means "stop", and the broker then aborts its read.

/** Delivery's side of the gate: the stream it hands the broker, and its two words. */
export interface BodyGate {
  stream: ReadableStream<Uint8Array>;
  /** Delivery admitted the body and reads it. Said once; later calls do nothing. */
  go(): void;
  /** Delivery is done with this answer: read whole, refused, cancelled or failed. */
  stop(): void;
}

export function createBodyGate(): BodyGate {
  let controller: ReadableByteStreamController | null = null;
  const state = { went: false, stopped: false };
  // The broker, or the transport between, may cancel the gate: it is then stopped, and stop() has no more to do.
  const stream = new ReadableStream({
    type: 'bytes',
    start: (started: ReadableByteStreamController) => void (controller = started),
    cancel: () => void (state.stopped = true),
  });
  return {
    stream,
    go() {
      if (state.went || state.stopped) return;
      state.went = true;
      controller?.enqueue(new Uint8Array([1]));
    },
    stop() {
      if (state.stopped) return;
      state.stopped = true;
      controller?.close();
    },
  };
}

/**
 * The broker's side: true once delivery says go, false when it stops first. `onStop` runs when the gate ends,
 * before or after go (an outage of the gate counts as an end).
 */
export function awaitGo(gate: ReadableStream<Uint8Array>, onStop: () => void): Promise<boolean> {
  const reader = gate.getReader();
  const word = reader.read().then(
    ({ done }) => !done,
    () => false,
  );
  const untilEnd = async (went: boolean) => {
    if (went) await reader.read().catch(() => {});
    onStop();
  };
  void word.then(untilEnd);
  return word;
}
