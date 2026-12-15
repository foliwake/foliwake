// What the read broker answers a streamed read with, across the boundary to delivery (a Worker's RPC call),
// and how delivery's store adapter takes it. A refusal is a value, never an error: an error thrown across RPC
// keeps only its message, so delivery could not tell a refusal from an outage. Only an outage (no answer, a
// failing store) is an error, and the adapter makes it StoreError('unavailable').
//
//   too_large   the object is over the ceiling of its key class (an index piece over a root's), with its size
//   refused     `class`: no class the broker serves has this key; `key`: the class is served, not to this caller
import {
  type BoundedReadOptions,
  type BoundedReadResult,
  type GetResult,
  type StreamResult,
  StoreError,
} from '@foliwake/versioned-repository/store';
import { decodeAnswer } from './broker-frames.js';
import { type BodyGate, createBodyGate } from './broker-gate.js';
import { createBoundedStore } from './read-limits.js';

export type RefusalReason = 'key' | 'class';

export type BrokerRefusal = { status: 'too_large'; size: number } | { status: 'refused'; why: RefusalReason };

/** A streamed read's answer from the broker: the store's answer, or a refusal. */
export type BrokerStreamResult = StreamResult | BrokerRefusal;

/** A bounded read through the broker: the store's answer, or the broker's refusal of the key. */
export type BrokeredReadResult = BoundedReadResult | { status: 'refused'; why: RefusalReason };

/** Asks the broker for one key: its framed answer (broker-frames.ts). Throws only when the broker did not answer. */
export type AskBroker = (key: string, gate: ReadableStream<Uint8Array>) => Promise<ReadableStream<Uint8Array>>;

/** A bounded read the caller cancelled: not an outage and not a refusal. Nothing of it is kept. */
export type AbortedRead = { status: 'aborted' };

export interface BrokeredStore {
  /** The whole object within the store's limit. A refusal fails the read, as an outage does: 503 once. */
  get(key: string): Promise<GetResult>;
  /** Within the caller's ceiling. A refusal and the caller's own cancellation are values; only an outage throws. */
  readBounded(key: string, maxBytes: number, options?: BoundedReadOptions): Promise<BrokeredReadResult | AbortedRead>;
}

/** A refusal carried through the shared bounded read, which knows only streams, to the adapter's two reads. */
class Refused extends Error {
  constructor(
    key: string,
    readonly refusal: BrokerRefusal,
  ) {
    super(`read of ${key} refused (${refusal.status === 'refused' ? refusal.why : 'too large'})`);
  }
}

const isRefusal = (answer: BrokerStreamResult): answer is BrokerRefusal =>
  answer.status === 'refused' || answer.status === 'too_large';

/** A refusal or the caller's cancellation as the read's value; any other failure is the outage it is. */
function settledAsValue(signal: AbortSignal | undefined) {
  return (error: unknown): BrokerRefusal | AbortedRead => {
    if (error instanceof Refused) return error.refusal;
    if (signal?.aborted) return { status: 'aborted' };
    throw error;
  };
}

function refusalAsOutage(error: unknown): never {
  if (error instanceof Refused) throw new StoreError('unavailable', `read broker: ${error.message}`);
  throw error;
}

/**
 * The broker's frame for one read. From the moment the gate exists, the caller's signal stops it: the broker
 * may be reading its store before its frame arrives, and the gate's end aborts that read.
 */
async function askWithGate(ask: AskBroker, key: string, gate: BodyGate, signal: AbortSignal | undefined) {
  const stop = () => gate.stop();
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await ask(key, gate.stream);
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** The broker's answer to one read, its frame cancelled by `signal` until the answer is there. */
async function openAnswer(ask: AskBroker, key: string, signal: AbortSignal | undefined): Promise<StreamResult> {
  const gate = createBodyGate();
  const framed = await askWithGate(ask, key, gate, signal);
  const answer = await decodeAnswer(framed, gate, signal).catch((error: unknown) => {
    throw error instanceof StoreError ? error : new StoreError('unavailable', `read broker: ${messageOf(error)}`);
  });
  if (isRefusal(answer)) throw new Refused(key, answer);
  return answer;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Delivery's store over the broker. Each object is refused by the size its stream reports before any byte is
 * consumed; the broker's stream is never ranged. A caller's signal ends the read wherever it is: the framed
 * answer is cancelled, which aborts the broker's own read of its store, also one still waiting for headers (a
 * signal itself cannot cross RPC; a stream's cancellation can). Such a read settles as `aborted`.
 */
export function createBrokeredStore(ask: AskBroker, maxObjectBytes: number): BrokeredStore {
  const getStream = (key: string, options?: { signal?: AbortSignal }) => openAnswer(ask, key, options?.signal);
  const bounded = createBoundedStore({ getStream }, maxObjectBytes);
  return {
    get: (key) => bounded.get(key).catch(refusalAsOutage),
    readBounded: (key, maxBytes, options) =>
      bounded.readBounded(key, maxBytes, options).catch(settledAsValue(options?.signal)),
  };
}
