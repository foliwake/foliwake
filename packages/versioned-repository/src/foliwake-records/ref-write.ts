// Restorable single-shot ref write for the existing Foliwake layout (R3 plan D7, P8a).
//
// A handle fixes everything one write of refs/<channel>.json sends: the key, the exact body bytes
// and the precondition (create-only when the ref must not exist yet, If-Match on a token
// otherwise). writeRefOnce sends exactly that once: no read, no retry, and an update never
// recreates a missing ref. The caller owns everything around it — durable intent before the write,
// what to do on each outcome, and recovery. writeRefOnce alone is not a safe publish operation.
//
// The handle is built either from a freshly prepared body (prepareRefWrite) or, after a
// restart, from the durable intent fields that already exist (restoreRefWrite): the body is
// the stored cas_body byte for byte and the precondition follows the rule the publisher has always
// used. Before a restored body is sent again it must agree with its own intent (P8b): a site-ref/1
// record of the intent's channel, naming this operation and its target release and generation. A
// body that does not is refused with a RefWriteIntegrityError and nothing is sent. The body's
// `site` is not compared: a rebase rebuilds the body with the recovering publisher's configured
// site while the intent keeps the site it was started with, so that comparison would refuse
// legitimate bodies; operation, release and generation already bind the body to its intent.
import { StoreError } from '../store/errors.js';
import type { Store, StoreToken } from '../store/types.js';
import { type Channel, JSON_TYPE, refKey } from './records.js';

/** What the ref must be for the write to apply. */
export type RefPrecondition = { readonly kind: 'absent' } | { readonly kind: 'token'; readonly token: StoreToken };

/** One prepared ref write (frozen). */
export interface RefWrite {
  readonly key: string;
  readonly channel: Channel | null;
  /** The ref body, sent as its UTF-8 bytes. */
  readonly body: string;
  readonly expected: RefPrecondition;
}

/**
 * A restored ref write whose recorded body does not agree with its intent (a corrupt or foreign
 * intent). Nothing was sent.
 */
export class RefWriteIntegrityError extends Error {
  readonly field: string;
  readonly operation: string;
  readonly channel: Channel | null;
  constructor(field: string, operation: string, channel: Channel | null, detail: string) {
    super(
      `Refusing to resend the ref write of operation ${operation} on ${channel ?? 'live'}: its recorded body ${detail}. ` +
        'Nothing was sent; the operation stays unresolved (commit_unknown) with its cache obligation. Inspect its intent in the state database before recovering again.',
    );
    this.name = 'RefWriteIntegrityError';
    this.field = field;
    this.operation = operation;
    this.channel = channel;
  }
}

/** The outcome of one ref write. */
export type RefWriteOutcome =
  | { status: 'applied'; token: StoreToken }
  /** Nothing was written: the ref exists (create-only), changed since the token, or is missing (an update never recreates it). */
  | { status: 'conflict'; reason: 'exists' | 'changed' | 'missing' }
  /** The store's answer was lost or unavailable: the write may or may not have applied. */
  | { status: 'unknown'; cause: StoreError };

function handle(channel: Channel | null, body: string, expected: RefPrecondition): RefWrite {
  if (typeof body !== 'string') throw new TypeError('ref write: body must be a string');
  if (expected.kind === 'token' && (typeof expected.token !== 'string' || expected.token === '')) throw new TypeError('ref write: a token precondition needs a non-empty token');
  return Object.freeze({ key: refKey(channel), channel, body, expected: Object.freeze({ ...expected }) });
}

/** A ref write for a body the caller has just built. */
export function prepareRefWrite({ channel, body, expected }: { channel: Channel | null; body: string; expected: RefPrecondition }): RefWrite {
  return handle(channel, body, expected);
}

/** The durable intent fields a ref write is restored from (all of them exist in today's and 9084a08's intents). */
export interface RefWriteIntentFields {
  operation_id: string;
  channel: Channel | null;
  init: boolean;
  base: { ref_token: StoreToken | null } | null;
  target: { site_release: string; generation: number };
  cas_body: string;
}

// The recorded body must be the ref this intent's commit writes (P8b).
function checkBody(intent: RefWriteIntentFields): void {
  const fail = (field: string, detail: string): never => {
    throw new RefWriteIntegrityError(field, intent.operation_id, intent.channel, detail);
  };
  let record: unknown;
  try {
    record = JSON.parse(intent.cas_body);
  } catch {
    fail('cas_body', 'is not valid JSON');
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) fail('cas_body', 'is not a JSON object');
  const ref = record as Record<string, unknown>;
  const expected: Array<[string, unknown]> = [
    ['schema', 'site-ref/1'],
    ['channel', intent.channel ?? 'live'],
    ['operation', intent.operation_id],
    ['site_release', intent.target.site_release],
    ['generation', intent.target.generation],
  ];
  for (const [field, want] of expected) {
    if (ref[field] !== want) fail(field, `has ${field} ${JSON.stringify(ref[field])}, the intent expects ${JSON.stringify(want)}`);
  }
}

/**
 * The ref write an intent recorded, restored without any new field: the body is `cas_body`; the
 * ref must be absent for an init or a first preview (`base.ref_token === null`), otherwise it must
 * still hold `base.ref_token`. Throws RefWriteIntegrityError when the body does not agree with the
 * intent (schema, channel, operation, target release and generation).
 */
export function restoreRefWrite(intent: RefWriteIntentFields): RefWrite {
  checkBody(intent);
  const createsRef = intent.init || (intent.channel === 'preview' && intent.base?.ref_token === null);
  if (createsRef) return handle(intent.channel, intent.cas_body, { kind: 'absent' });
  const token = intent.base?.ref_token;
  if (typeof token !== 'string') throw new TypeError('ref write: an update needs base.ref_token');
  return handle(intent.channel, intent.cas_body, { kind: 'token', token });
}

/**
 * Sends the handle's write exactly once. `ambiguous` and `unavailable` store errors become
 * `unknown`; any other error propagates unchanged.
 */
export async function writeRefOnce(store: Pick<Store, 'putCreateOnly' | 'putIfMatch'>, write: RefWrite): Promise<RefWriteOutcome> {
  const bytes = Buffer.from(write.body, 'utf8');
  try {
    if (write.expected.kind === 'absent') {
      const result = await store.putCreateOnly(write.key, bytes, JSON_TYPE);
      return result.status === 'created' ? { status: 'applied', token: result.token } : { status: 'conflict', reason: 'exists' };
    }
    const result = await store.putIfMatch(write.key, bytes, write.expected.token, JSON_TYPE);
    if (result.status === 'ok') return { status: 'applied', token: result.token };
    return { status: 'conflict', reason: result.status === 'missing' ? 'missing' : 'changed' };
  } catch (error) {
    if (error instanceof StoreError && (error.kind === 'ambiguous' || error.kind === 'unavailable')) return { status: 'unknown', cause: error };
    throw error;
  }
}
