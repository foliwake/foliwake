// Trying again: a night's backup must not fail because a connection broke for a moment, nor wait for hours.
import { unlessAborted } from '../../../shared/idle-watch.js';
import { type Clock, SYSTEM_CLOCK } from '../attempts.js';
import { isTemporary } from './bucket-failure.js';

const SECOND = 1000;

export interface Patience {
  clock: Clock;
  /** The pause before each new try, in ms. */
  pauses: readonly number[];
  signal: AbortSignal;
  /** How long `age` may give out nothing while its output is waited for, in ms. */
  silenceMs: number;
}

export const patience = (options: Partial<Patience> = {}): Patience => ({
  clock: SYSTEM_CLOCK,
  pauses: [SECOND, 5 * SECOND, 15 * SECOND, 30 * SECOND],
  signal: new AbortController().signal,
  silenceMs: 120 * SECOND,
  ...options,
});

/** Waits before try number `tried + 1`; false when there is none any more. */
export async function mayTryAgain(
  tried: number,
  error: unknown,
  { clock, pauses, signal }: Patience,
): Promise<boolean> {
  signal.throwIfAborted();
  const pause = pauses[tried - 1];
  if (pause === undefined || !isTemporary(error)) return false;
  await unlessAborted(clock.pause(pause), signal);
  return true;
}

/** `work`, begun again after a temporary failure; it is told how often it was tried before. */
export async function patiently<T>(options: Patience, work: (before: number) => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try {
      return await work(tried - 1);
    } catch (error) {
      if (!(await mayTryAgain(tried, error, options))) throw error;
    }
  }
}
