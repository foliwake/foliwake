// For a command that must tidy up when it is stopped: Ctrl+C, SIGTERM or a closed terminal aborts its work, which ends as
// it can, and then the process ends with the code of the signal. A second signal ends the process at once.
const CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
type Signal = keyof typeof CODES;

export async function untilSignal<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let stoppedBy: Signal | null = null;
  const stop = (signal: Signal): void => {
    letGo();
    stoppedBy = signal;
    controller.abort(new Error(`Stopped (${signal}).`));
  };
  const signals = Object.keys(CODES) as Signal[];
  const letGo = (): void => {
    for (const signal of signals) process.removeListener(signal, stop);
  };
  for (const signal of signals) process.on(signal, stop);
  try {
    return await work(controller.signal);
  } catch (error) {
    if (stoppedBy === null) throw error;
    process.stderr.write(`Stopped (${stoppedBy}). What was not finished is not kept.\n`);
    process.exit(CODES[stoppedBy]);
  } finally {
    letGo();
  }
}
