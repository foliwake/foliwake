// For a command that must tidy up when it is stopped: Ctrl+C, SIGTERM or a closed terminal aborts its work, which ends
// as it can, and then the process ends with the code of the signal, also when the work was done in that very moment. A
// second signal ends the process at once.
const CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
type Signal = keyof typeof CODES;

function endBy(signal: Signal, said: string): never {
  process.stderr.write(`Stopped (${signal}). ${said}\n`);
  process.exit(CODES[signal]);
}

export async function untilSignal<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const stopped = { by: null as Signal | null };
  const stop = (signal: Signal): void => {
    letGo();
    stopped.by = signal;
    controller.abort(new Error(`Stopped (${signal}).`));
  };
  const signals = Object.keys(CODES) as Signal[];
  const letGo = (): void => {
    for (const signal of signals) process.removeListener(signal, stop);
  };
  for (const signal of signals) process.on(signal, stop);
  try {
    const result = await work(controller.signal);
    if (stopped.by === null) return result;
    return endBy(stopped.by, 'The work was already done, and its result is kept.');
  } catch (error) {
    if (stopped.by === null) throw error;
    return endBy(stopped.by, 'What was not finished is not kept.');
  } finally {
    letGo();
  }
}
