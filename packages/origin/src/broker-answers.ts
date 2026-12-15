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
import { createBoundedStore } from './read-limits.js';

export type RefusalReason = 'key' | 'class';

export type BrokerRefusal = { status: 'too_large'; size: number } | { status: 'refused'; why: RefusalReason };

/** A streamed read's answer from the broker: the store's answer, or a refusal. */
export type BrokerStreamResult = StreamResult | BrokerRefusal;

/** A bounded read through the broker: the store's answer, or the broker's refusal of the key. */
export type BrokeredReadResult = BoundedReadResult | { status: 'refused'; why: RefusalReason };

/** Asks the broker for one key. Throws only when the broker did not answer. */
export type AskBroker = (key: string) => Promise<BrokerStreamResult>;

export interface BrokeredStore {
  /** The whole object within the store's limit. A refusal fails the read, as an outage does: 503 once. */
  get(key: string): Promise<GetResult>;
  /** Within the caller's ceiling. A refusal is a value; only an outage throws. */
  readBounded(key: string, maxBytes: number, options?: BoundedReadOptions): Promise<BrokeredReadResult>;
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

function refusalAsValue(error: unknown): BrokerRefusal {
  if (error instanceof Refused) return error.refusal;
  throw error;
}

function refusalAsOutage(error: unknown): never {
  if (error instanceof Refused) throw new StoreError('unavailable', `read broker: ${error.message}`);
  throw error;
}

/**
 * Delivery's store over the broker. Each object is refused by the size its stream reports before any byte is
 * consumed; the broker's stream is never ranged. A caller's signal ends the read: before the answer it is no
 * longer waited for, and a stream that opens later or is being read is cancelled, which ends the broker's own
 * read of its store (a signal itself cannot cross RPC).
 */
export function createBrokeredStore(ask: AskBroker, maxObjectBytes: number): BrokeredStore {
  const getStream = async (key: string): Promise<StreamResult> => {
    const answer = await ask(key);
    if (isRefusal(answer)) throw new Refused(key, answer);
    return answer;
  };
  const bounded = createBoundedStore({ getStream }, maxObjectBytes);
  return {
    get: (key) => bounded.get(key).catch(refusalAsOutage),
    readBounded: (key, maxBytes, options) => bounded.readBounded(key, maxBytes, options).catch(refusalAsValue),
  };
}
