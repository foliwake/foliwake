// Record reads of an inspection (boundary.ts): one logical call per record, under one lane, charged to the request
// budget before it starts, and bounded in bytes. A record is read only when its key passes a record grammar
// (keys.ts); anything else is refused (INSPECT_KEY_REFUSED) and counted, never read.
import { readBounded } from '@foliwake/versioned-repository/store';

import type { GetResult, Store } from '../store/types.js';
import type { RequestBudget } from './budget.js';
import { isRecordKey } from './keys.js';
import type { LaneScope, PhaseQueue } from './lanes.js';
import { InspectError, InspectStop } from './stop.js';
import { type ReadPrimitives, trackedStore } from './tracked-store.js';

/** One record read. A stop of the queue or the build is thrown (InspectStop), not answered. */
export type RecordRead =
  | { status: 'ok'; key: string; value: unknown; body: Buffer; size: number }
  | { status: 'missing'; key: string }
  | { status: 'too-large'; key: string; size: number }
  | { status: 'invalid'; key: string; body: Buffer }
  | { status: 'failed'; key: string; message: string; error: unknown };

/** Whether a read gave nothing that can be used, and not because the record is missing. */
export const isUnreadable = (read: RecordRead): boolean => read.status !== 'ok' && read.status !== 'missing';

/** What record reads need: the store, the budget, and the phase queue they run in. */
export interface RecordReadContext {
  store: ReadPrimitives;
  budget: RequestBudget;
  queue: PhaseQueue;
}

type Bounded = Awaited<ReturnType<typeof readBounded>>;

/** A store failure, kept as it was thrown. */
interface Failed {
  status: 'failed';
  error: unknown;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function refuseKey(context: RecordReadContext, key: unknown): never {
  context.budget.take('records');
  context.budget.refusedKey();
  throw new InspectError('INSPECT_KEY_REFUSED', 'the inspector reads only record keys it knows', {
    key: typeof key === 'string' ? key.slice(0, 200) : null,
  });
}

/** The bytes of `key` within the per-record ceiling; the request's byte total is reserved before they are read. */
async function boundedBytes(context: RecordReadContext, key: string, scope: LaneScope) {
  const { budget } = context;
  let overTotal = false;
  const admit = (size: number) => {
    overTotal = !budget.admit('recordBytes', size);
    return !overTotal;
  };
  const store = trackedStore(context.store, scope);
  const result = await readBounded(store, key, budget.limits.recordMaxBytes, { signal: scope.signal, admit });
  if (overTotal) {
    context.queue.stop('record-bytes');
    throw new InspectStop('record-bytes');
  }
  return result;
}

function answerOf(key: string, result: Bounded): RecordRead {
  if (result.status === 'missing') return { status: 'missing', key };
  if (result.status === 'too_large') return { status: 'too-large', key, size: result.size };
  try {
    const value: unknown = JSON.parse(result.body.toString('utf8'));
    return { status: 'ok', key, value, body: result.body, size: result.body.byteLength };
  } catch {
    return { status: 'invalid', key, body: result.body };
  }
}

/** The bytes of one record key, or why not. Store failures are answers (`failed`), stops are thrown. */
async function readKey(context: RecordReadContext, key: string): Promise<Bounded | Failed> {
  const { budget, queue } = context;
  const admit = () => (budget.take('records') ? null : budget.stopOf('records'));
  try {
    const result = await queue.run(admit, (scope) => boundedBytes(context, key, scope));
    if (result.status === 'too_large') budget.unreadableRead();
    return result;
  } catch (error) {
    if (error instanceof InspectStop || error instanceof InspectError) throw error;
    budget.unreadableRead();
    return { status: 'failed', error };
  }
}

/** One record, parsed. */
export async function readRecord(context: RecordReadContext, key: string): Promise<RecordRead> {
  if (!isRecordKey(key)) refuseKey(context, key);
  const result = await readKey(context, key);
  const read: RecordRead =
    result.status === 'failed'
      ? { status: 'failed', key, message: messageOf(result.error), error: result.error }
      : answerOf(key, result);
  if (read.status === 'invalid') context.budget.unreadableRead();
  return read;
}

const tooLarge = (key: string): InspectError =>
  new InspectError('STORE_UNAVAILABLE', `${key} is larger than the inspector reads`, { key });

/** A typed read as a store's `get` answers it: a failure and a record over the ceiling are thrown. */
export function asGetResult(read: RecordRead): GetResult {
  if (read.status === 'missing') return { status: 'missing' };
  if (read.status === 'failed') throw read.error;
  if (read.status === 'too-large') throw tooLarge(read.key);
  return { status: 'ok', body: read.body, token: '', contentType: null };
}

/**
 * A metered, allowlisted `get` for existing helpers that take Pick<Store, 'get'> (the binding readers, the raw
 * record reader). It answers as a store does: a store failure throws the store's own error. A record over the
 * ceiling is refused by its size, before its bytes are read (STORE_UNAVAILABLE).
 */
export function meteredGet(context: RecordReadContext): Pick<Store, 'get'> {
  return {
    async get(key: string): Promise<GetResult> {
      if (!isRecordKey(key)) refuseKey(context, key);
      const result = await readKey(context, key);
      if (result.status === 'failed') throw result.error;
      if (result.status === 'missing') return { status: 'missing' };
      if (result.status === 'too_large') throw tooLarge(key);
      return { status: 'ok', body: result.body, token: result.token ?? '', contentType: result.contentType };
    },
  };
}
