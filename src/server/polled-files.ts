// Files the watchers of code and content do not see, polled while `foliwake dev` watches: the tables of collections and
// the drafts of pictures. Each poll looks at the files and tells which changed, came or went; no file is read.

/** What a poll saw: each file, with a text that is another one once the file changed. */
export type Observed = ReadonlyMap<string, string>;

export interface PolledFiles {
  observe: () => Promise<Observed>;
  /** As the content watcher's `rescanIntervalMs`: 0 turns polling off; at least MIN_INTERVAL_MS otherwise. */
  intervalMs?: number | undefined;
  onChange: (files: string[]) => void;
  onError: (error: unknown) => void;
}

/** Polling interval without one given: the content rescan of `dev --watch`. */
const DEFAULT_INTERVAL_MS = 1000;
/** The shortest interval polled: a smaller one is raised to it, so a poll never runs back to back. */
export const MIN_INTERVAL_MS = 100;

/** The interval polled, or null when polling is off; refuses what the content watcher refuses. */
function intervalOf(intervalMs: number | undefined): number | null {
  const value = intervalMs ?? DEFAULT_INTERVAL_MS;
  if (!Number.isFinite(value) || value < 0) throw new TypeError('`intervalMs` must be a non-negative number');
  return value === 0 ? null : Math.max(value, MIN_INTERVAL_MS);
}

function changes(before: Observed, now: Observed): string[] {
  const names = new Set([...before.keys(), ...now.keys()]);
  return [...names].filter((file) => before.get(file) !== now.get(file)).sort();
}

/** Starts polling; the files present now are the baseline. Resolves with the stop. */
export async function watchPolled({ observe, intervalMs, onChange, onError }: PolledFiles): Promise<() => void> {
  const interval = intervalOf(intervalMs);
  if (interval === null) return () => {};
  let known = await observe();
  let stopped = false;
  let running = false;
  const tick = async (): Promise<void> => {
    const now = await observe();
    const changed = changes(known, now);
    known = now;
    if (changed.length > 0 && !stopped) onChange(changed);
  };
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    tick()
      .catch(onError)
      .finally(() => (running = false));
  }, interval);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
