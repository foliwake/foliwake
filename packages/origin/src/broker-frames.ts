// The broker's answer to a streamed read as one byte stream, so that the delivery Worker can cancel a read the
// broker has already started. An AbortSignal cannot cross Workers RPC; a ReadableStream can, and cancelling it
// reaches the other side. So the broker returns the stream at once and only then reads its store, under a
// signal that the stream's cancellation aborts: a read still waiting for the store's headers ends too.
//
// The stream: a 4-byte big-endian length, a UTF-8 JSON header (the answer without its body: a store answer's
// facts, a refusal, or `error` when the broker failed), then the object's bytes for an `ok` answer. The body
// is read from the store only after delivery's go on the gate (broker-gate.ts), whatever the transport reads.
import type { StreamResult } from '@foliwake/versioned-repository/store';
import type { BrokerStreamResult } from './broker-answers.js';
import { type BodyGate, awaitGo } from './broker-gate.js';

type Header = Exclude<BrokerStreamResult, { status: 'ok' }> | Omit<OpenedStream, 'stream'> | BrokerFailure;
type OpenedStream = Extract<StreamResult, { status: 'ok' }>;
/** The broker did not answer the read: an outage, never a refusal. */
export type BrokerFailure = { status: 'error'; message: string };

const LENGTH_BYTES = 4;

function headerBytes(header: Header): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const bytes = new Uint8Array(LENGTH_BYTES + json.byteLength);
  new DataView(bytes.buffer).setUint32(0, json.byteLength);
  bytes.set(json, LENGTH_BYTES);
  return bytes;
}

function headerOf(answer: BrokerStreamResult): Header {
  if (answer.status !== 'ok') return answer;
  const { stream: _body, ...facts } = answer;
  return facts;
}

/** The store's answer as its header, enqueued unless the stream was cancelled meanwhile; its body's reader. */
async function startAnswer(controller: ReadableByteStreamController, read: Promise<unknown>, signal: AbortSignal) {
  const answer = await read.then(
    (value) => value as BrokerStreamResult,
    (error: unknown): BrokerFailure => ({ status: 'error', message: messageOf(error) }),
  );
  const body = answer.status === 'ok' ? answer.stream : null;
  if (signal.aborted) {
    void body?.cancel().catch(() => {});
    return null;
  }
  controller.enqueue(headerBytes(answer.status === 'error' ? answer : headerOf(answer)));
  return body?.getReader() ?? null;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// A copy of each chunk: a byte stream takes ownership of what it is given, and a store may reuse its buffers.
async function pumpBody(controller: ReadableByteStreamController, body: ReadableStreamDefaultReader<Uint8Array>) {
  const { done, value } = await body.read();
  if (done) controller.close();
  else controller.enqueue(new Uint8Array(value));
}

/** Errors the frame: the broker's read ended. A frame already cancelled by delivery has nothing to end. */
function endFrame(controller: ReadableByteStreamController): void {
  try {
    controller.error(new Error('the broker ended the read: its gate failed or stopped'));
  } catch {
    // already cancelled or closed
  }
}

/**
 * The broker's side: the framed answer of `read`. The read starts with the stream, before anyone reads it;
 * its body is read only after delivery's go on `gate`. Cancelling the stream, or the gate's end, aborts the
 * read's signal; cancelling the stream also cancels the store's body when there is one.
 */
export function answerStream(
  read: (signal: AbortSignal) => Promise<BrokerStreamResult>,
  gate: ReadableStream<Uint8Array>,
): ReadableStream {
  const reading = new AbortController();
  const go = awaitGo(gate, () => reading.abort());
  let answered: Promise<ReadableStreamDefaultReader<Uint8Array> | null> = Promise.resolve(null);
  const start = (controller: ReadableByteStreamController) => {
    const answer = Promise.resolve().then(() => read(reading.signal));
    answered = startAnswer(controller, answer, reading.signal);
  };
  // A read ended on the broker's side (the gate failed or stopped, the stream was cancelled) ends the frame too,
  // so that delivery never waits for an answer that will not come.
  const pull = async (controller: ReadableByteStreamController) => {
    const body = await answered;
    if (reading.signal.aborted) return endFrame(controller);
    if (body === null) return controller.close();
    const went = await go;
    if (!went || reading.signal.aborted) return endFrame(controller);
    await pumpBody(controller, body);
  };
  const cancel = async (reason: unknown) => {
    reading.abort(reason);
    await (await answered)?.cancel(reason);
  };
  return new ReadableStream({ type: 'bytes', start, pull, cancel });
}

// ---------------------------------------------------------------- delivery's side

/** Bytes read so far from a framed answer, and its reader. */
interface Received {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  bytes: Uint8Array;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.byteLength + b.byteLength);
  joined.set(a);
  joined.set(b, a.byteLength);
  return joined;
}

/** Reads until `count` bytes have arrived; the broker ending before that is a failure of the broker. */
async function receiveAtLeast(received: Received, count: number): Promise<void> {
  while (received.bytes.byteLength < count) {
    const { done, value } = await received.reader.read();
    if (done) throw new Error('the broker ended its answer early');
    received.bytes = concat(received.bytes, value);
  }
}

/** The next chunk of the frame; a failure ends the gate, so the broker stops reading, and is passed on. */
async function readOrStop(received: Received, gate: BodyGate) {
  try {
    return await received.reader.read();
  } catch (error) {
    gate.stop();
    throw error;
  }
}

/** The rest of a framed answer as the object's body: what arrived after the header, then the stream. */
function bodyAfter(received: Received, offset: number, gate: BodyGate): ReadableStream<Uint8Array> {
  let rest: Uint8Array | null = received.bytes.subarray(offset);
  const pull = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    gate.go();
    if (rest !== null && rest.byteLength > 0) controller.enqueue(rest);
    rest = null;
    const { done, value } = await readOrStop(received, gate);
    if (!done) return controller.enqueue(value);
    gate.stop();
    controller.close();
  };
  const cancel = (reason: unknown) => {
    gate.stop();
    return received.reader.cancel(reason);
  };
  return new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
}

/** The header of a framed answer, parsed; a broker failure is thrown as its message. */
async function receiveHeader(received: Received): Promise<{ header: Header; end: number }> {
  await receiveAtLeast(received, LENGTH_BYTES);
  const length = new DataView(received.bytes.buffer, received.bytes.byteOffset).getUint32(0);
  const end = LENGTH_BYTES + length;
  await receiveAtLeast(received, end);
  const header = JSON.parse(new TextDecoder().decode(received.bytes.subarray(LENGTH_BYTES, end))) as Header;
  if (header.status === 'error') throw new Error(header.message);
  return { header, end };
}

/**
 * Delivery's side: the answer a framed stream carries, its body a stream of the rest that says go on `gate`
 * when first read. Throws when the broker failed or the frame is broken. `signal` cancels the stream until
 * the header has arrived, which ends the broker's read; after that the body's own cancellation does.
 */
export async function decodeAnswer(stream: ReadableStream<Uint8Array>, gate: BodyGate, signal?: AbortSignal) {
  const received: Received = { reader: stream.getReader(), bytes: new Uint8Array(0) };
  const cancel = () => {
    gate.stop();
    void received.reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const { header, end } = await receiveHeader(received);
    if (header.status === 'ok') return { ...header, stream: bodyAfter(received, end, gate) } as BrokerStreamResult;
    cancel();
    return header as BrokerStreamResult;
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
