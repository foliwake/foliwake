// One result kept for as long as its inputs do not change (`foliwake dev --watch`: the built site and the site code).
//
// Every call observes the inputs first, so nothing older than the call is answered and no watcher has to have seen an
// edit. Calls that observe the same inputs share one build. The inputs are observed before the build reads them: an
// edit made during a build is seen by the next call, which builds again.
import { setImmediate, setTimeout } from 'node:timers/promises';

/** The inputs as they are at one moment. */
export interface ObservedInputs {
  /** Equal while no input changed. */
  key: string;
  /** False right after a change: a second one could still leave the same times. */
  settled: boolean;
}

export interface KeptBuildOptions<T> {
  observe: () => ObservedInputs | Promise<ObservedInputs>;
  build: () => Promise<T>;
  /** Whether a kept result still counts although no input changed; absent: always. */
  isPresent?: (value: T) => boolean | Promise<boolean>;
  /** How long a call waits, once, for inputs that changed a moment ago. */
  settleMs: number;
  /** The result for the same inputs when the kept one no longer counts: itself, or another one; absent: `build`. */
  again?: (value: T) => Promise<T>;
}

/**
 * Answers the build of the present inputs. A failed build is not kept: the next call builds again. Inputs that
 * keep changing are built as they are after one wait, and that build is not kept either.
 */
export function createKeptBuild<T>({
  observe,
  build,
  isPresent = () => true,
  settleMs,
  again = () => build(),
}: KeptBuildOptions<T>): () => Promise<T> {
  let kept: { key: string; value: T } | null = null;
  let running: { key: string; result: Promise<T> } | null = null;
  let looking: Promise<ObservedInputs> | null = null;

  /** The inputs observed after this call; calls that wait for the same look share it. */
  function look(): Promise<ObservedInputs> {
    looking ??= setImmediate().then(() => {
      looking = null; // a later call needs a later look
      return observe();
    });
    return looking;
  }

  async function run(inputs: ObservedInputs): Promise<T> {
    const before = kept?.key === inputs.key ? kept : null;
    kept = null;
    const value = await (before === null ? build() : again(before.value));
    if (inputs.settled) kept = { key: inputs.key, value };
    return value;
  }

  function start(inputs: ObservedInputs): Promise<T> {
    const result = run(inputs).finally(() => (running = null));
    running = { key: inputs.key, result };
    return result;
  }

  return async () => {
    let waited = false;
    for (;;) {
      const inputs = await look();
      const found = kept;
      if (found?.key === inputs.key && (await isPresent(found.value))) return found.value;
      if (running?.key === inputs.key) return running.result;
      if (!inputs.settled && !waited) {
        waited = true;
        await setTimeout(settleMs);
        continue;
      }
      if (running === null) return start(inputs);
      // A build of older inputs: one at a time, then the inputs as they are by then.
      await running.result.catch(() => undefined);
    }
  };
}
