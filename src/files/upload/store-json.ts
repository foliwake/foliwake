// Small JSON records in a site's store: upload sessions, upload claims and validation receipts (file-layer §6.2).
// Read with their token; written create-only or only over the token read (putIfMatch). No lock anywhere: every
// process that serves the site sees the same records (Cloud-ready: state in the store only).
import { within } from '../../shared/within.js';
import { StoreError } from '../../store/errors.js';
import type { Store, StoreToken } from '../../store/types.js';

/** A record and the token it was read with. */
export interface Stored<T> {
  value: T;
  token: StoreToken;
}

/**
 * How long the store may take for one of these small requests, its own tries included. Much waits for them, some of it
 * in a turn or with something held, so none may stay unanswered.
 */
export const RECORD_ANSWERS_MS = 60_000;

/** Whether a write that was not answered in time was done is not known, as after a lost answer. */
const answered = <T>(work: Promise<T>, key: string, kind: 'unavailable' | 'ambiguous'): Promise<T> =>
  within(RECORD_ANSWERS_MS, work, () => new StoreError(kind, `${key}: the store did not answer in time`));

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(`${JSON.stringify(value)}\n`);

/** The record at `key`, or null when there is none. A record that is not JSON is an integrity failure. */
export async function readRecord<T>(store: Store, key: string): Promise<Stored<T> | null> {
  const found = await answered(store.get(key), key, 'unavailable');
  if (found.status === 'missing') return null;
  try {
    return { value: JSON.parse(found.body.toString('utf8')) as T, token: found.token };
  } catch (error) {
    throw new StoreError('integrity', `${key} is not a JSON record`, { cause: error });
  }
}

/** Writes the record only when the key is absent; null when it exists. */
export async function createRecord<T>(store: Store, key: string, value: T): Promise<Stored<T> | null> {
  const written = await answered(store.putCreateOnly(key, encode(value), 'application/json'), key, 'ambiguous');
  return written.status === 'created' ? { value, token: written.token } : null;
}

/** Replaces the record only when it is still at `token`; null when another write came first. */
export async function replaceRecord<T>(store: Store, key: string, value: T, token: StoreToken) {
  const written = await answered(store.putIfMatch(key, encode(value), token, 'application/json'), key, 'ambiguous');
  return written.status === 'ok' ? ({ value, token: written.token } as Stored<T>) : null;
}
