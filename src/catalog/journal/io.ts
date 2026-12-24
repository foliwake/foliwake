// The store calls of the catalog journal, each bounded by a deadline (docs/contracts/media-catalog.md §3.4): a call
// carries the deadline to the store, and one still running at it is abandoned. Its late result is ignored; an
// abandoned write is ambiguous (it may still land), an abandoned read is unknown. Every outcome is a value: the
// dispatcher of commit.ts decides what each one means.
import { StoreError } from '../../store/errors.js';
import type { Store, StoreToken } from '../../store/types.js';
import type { Clock } from './clock.js';

export const JSON_TYPE = 'application/json';

/** A store failure that says nothing about the bytes, sorted the way the journal treats it. */
export type Failure =
  | { status: 'ambiguous'; error: unknown }
  | { status: 'unavailable'; error: unknown }
  | { status: 'unsupported'; error: unknown }
  | { status: 'integrity'; error: unknown };

export type GetOutcome = { status: 'ok'; body: Buffer; token: StoreToken } | { status: 'missing' } | Failure;
export type CreateOutcome = { status: 'created'; token: StoreToken } | { status: 'exists' } | Failure;
export type SwapOutcome = { status: 'ok'; token: StoreToken } | { status: 'precondition_failed' | 'missing' } | Failure;

/** How a store error of a write is treated: a misconfigured bucket is a store that did not answer. */
function failureOf(error: unknown, write: boolean): Failure {
  if (!(error instanceof StoreError)) return { status: write ? 'ambiguous' : 'unavailable', error };
  if (error.kind === 'missing_bucket') return { status: 'unavailable', error };
  return { status: error.kind, error };
}

const ABANDONED = Symbol('abandoned');

/**
 * Runs `call` until `deadline` (a time of `clock`), or until `stop` aborts (the walk it serves stopped). A deadline
 * already passed starts nothing (`notSent`); a call still running at either is abandoned, its signal aborted, and its
 * late result or failure dropped.
 */
async function within<T>(
  clock: Clock,
  deadline: number,
  call: (signal: AbortSignal) => Promise<T>,
  stop?: AbortSignal,
) {
  const remaining = deadline - clock.now();
  if (remaining <= 0 || stop?.aborted) return { notSent: true as const };
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let abandon = () => {};
  const expiry = new Promise<typeof ABANDONED>((resolve) => {
    abandon = () => {
      controller.abort(new DOMException('the catalog call was abandoned', 'TimeoutError'));
      resolve(ABANDONED);
    };
    timer = setTimeout(abandon, remaining);
    stop?.addEventListener('abort', abandon, { once: true });
  });
  const running = call(controller.signal);
  running.catch(() => undefined);
  try {
    const value = await Promise.race([running, expiry]);
    return value === ABANDONED ? { abandoned: true as const } : { value: value as T };
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener('abort', abandon);
  }
}

const deadlineError = (what: string) => new StoreError('ambiguous', `${what}: abandoned at its deadline`);

/** One get, by `deadline`; `stop` abandons it earlier. */
export async function getWithin(
  store: Store,
  clock: Clock,
  deadline: number,
  key: string,
  stop?: AbortSignal,
): Promise<GetOutcome> {
  try {
    const ran = await within(clock, deadline, (signal) => store.get(key, { signal }), stop);
    if ('notSent' in ran || 'abandoned' in ran) return { status: 'unavailable', error: deadlineError(`get ${key}`) };
    const found = ran.value;
    return found.status === 'ok' ? { status: 'ok', body: found.body, token: found.token } : { status: 'missing' };
  } catch (error) {
    return failureOf(error, false);
  }
}

/** One create-only put, by `deadline`. A write never sent is certainly unapplied; an abandoned one is ambiguous. */
export async function createWithin(
  store: Store,
  clock: Clock,
  deadline: number,
  key: string,
  bytes: Buffer,
): Promise<CreateOutcome> {
  try {
    const ran = await within(clock, deadline, (signal) => store.putCreateOnly(key, bytes, JSON_TYPE, { signal }));
    if ('notSent' in ran) return { status: 'unavailable', error: deadlineError(`create ${key}`) };
    if ('abandoned' in ran) return { status: 'ambiguous', error: deadlineError(`create ${key}`) };
    return ran.value;
  } catch (error) {
    return failureOf(error, true);
  }
}

/** One conditional write over `token`, by `deadline`. */
export async function swapWithin(
  store: Store,
  clock: Clock,
  deadline: number,
  key: string,
  bytes: Buffer,
  token: StoreToken,
): Promise<SwapOutcome> {
  try {
    const call = (signal: AbortSignal) => store.putIfMatch(key, bytes, token, JSON_TYPE, { signal });
    const ran = await within(clock, deadline, call);
    if ('notSent' in ran) return { status: 'unavailable', error: deadlineError(`write ${key}`) };
    if ('abandoned' in ran) return { status: 'ambiguous', error: deadlineError(`write ${key}`) };
    return ran.value;
  } catch (error) {
    return failureOf(error, true);
  }
}
