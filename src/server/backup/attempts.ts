// A copy that is only good when nothing changed meanwhile: it is made again, a few times, with longer and longer
// pauses, so that a sync or a publication that runs now has time to end.
import { DataBackupError } from './data-files.js';
import type { DiscardedCopy } from './manifest.js';

export const MAX_ATTEMPTS = 5;
/** No attempt starts later than this after the first one. */
export const ATTEMPTS_WITHIN_MS = 60 * 60_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** The pause after each attempt but the last. */
const PAUSES_MS = [15 * SECOND, 2 * MINUTE, 8 * MINUTE, 20 * MINUTE];

export interface Clock {
  now(): Date;
  pause(ms: number): Promise<void>;
}

export const SYSTEM_CLOCK: Clock = {
  now: () => new Date(),
  pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export type Attempt<T> = { value: T } | { discarded: string };

const seconds = (ms: number): string => (ms < MINUTE ? `${ms / SECOND} seconds` : `${ms / MINUTE} minutes`);

function failed(discarded: readonly DiscardedCopy[]): DataBackupError {
  const reasons = [...new Set(discarded.map(({ reason }) => reason))].join('; ');
  return new DataBackupError(
    `No backup was made: something ran or changed during each of ${discarded.length} attempts (${reasons}). ` +
      'Run it again when the server is quiet, or stop the server for it.',
  );
}

/** Runs `attempt` until one is good. `discarded`: the copies thrown away so far, also for the manifest. */
export async function untilUndisturbed<T>(
  attempt: (discarded: readonly DiscardedCopy[]) => Promise<Attempt<T>>,
  { clock, log }: { clock: Clock; log: (line: string) => void },
): Promise<T> {
  const discarded: DiscardedCopy[] = [];
  const started = clock.now().getTime();
  for (let round = 0; round < MAX_ATTEMPTS; round++) {
    const at = clock.now();
    if (at.getTime() - started > ATTEMPTS_WITHIN_MS) break;
    const result = await attempt(discarded);
    if ('value' in result) return result.value;
    discarded.push({ at: at.toISOString(), reason: result.discarded });
    const pause = PAUSES_MS[round];
    if (pause === undefined) break;
    log(`This copy is not used: ${result.discarded}. The next attempt follows in ${seconds(pause)}.`);
    await clock.pause(pause);
  }
  throw failed(discarded);
}
