// How a server command stops on Ctrl+C or SIGTERM (`server`, and through DirectCommand `admin`,
// `integration serve`, `serve`, `dev`), in this order:
//
// 1. its `stop`: the listeners take no new work and what runs finishes (an integration command, a
//    dashboard job, a core operation), at most STOP_TIMEOUT_MS;
// 2. the traces are flushed (src/observability/export.ts: at most 4 s), so the spans of the work that
//    finished in step 1 are delivered too;
// 3. the process exits: 0, or 1 when `stop` failed or took longer than STOP_TIMEOUT_MS.
//
// The handlers stay installed until the exit: a second Ctrl+C or SIGTERM while it stops is ignored
// (one line on stderr says so), so it cannot cut the flush short or end the process by the signal.
import type { Server } from 'node:http';

/** Stops the listeners: no new work, and what runs has finished, when it settles. */
export type StopListeners = () => Promise<void>;
/** How a server registers its stop (src/cli/process/*). */
export type OnStop = (stop: StopListeners) => void;

/** Closes `server`: settles when it has stopped listening and its open connections have ended. */
export function closed(server: Pick<Server, 'close'>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

/** Flushes and stops the trace export of this process, if any (never throws). */
export async function flushTraces(): Promise<void> {
  const { stopExport } = await import('../observability/export.js');
  await stopExport();
}

/** How long a stop waits for the work that runs. */
export const STOP_TIMEOUT_MS = 30_000;

export interface SignalStop {
  stop: StopListeners;
  /** Flushes the traces of this process (never rejects). */
  flush: () => Promise<void>;
  exit: (code: number) => void;
  warn: (line: string) => void;
  /** Where the signals come from (tests: an emitter of their own). */
  signals?: Pick<NodeJS.EventEmitter, 'on'>;
  timeoutMs?: number;
}

/** Runs `stop` within `timeoutMs`: resolves to the exit code (0, or 1 with a warning). */
async function stopWithin(stop: StopListeners, timeoutMs: number, warn: (line: string) => void): Promise<number> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    // Referenced: once the listeners are closed, it may be all that keeps the process to its deadline.
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const outcome = await Promise.race([stop().then(() => 'stopped' as const), timeout]);
    if (outcome === 'stopped') return 0;
    warn(`Warning: the work still running did not finish within ${timeoutMs / 1000} s; stopping without it.`);
    return 1;
  } catch (error) {
    warn(`Warning: stopping failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    clearTimeout(timer);
  }
}

/** Installs the SIGINT/SIGTERM handlers of a server command; resolves when it has stopped (just before the exit). */
export function stopOnSignals({ stop, flush, exit, warn, signals = process, timeoutMs = STOP_TIMEOUT_MS }: SignalStop): Promise<void> {
  return new Promise((resolve) => {
    let stopping = false;
    const onSignal = (): void => {
      if (stopping) {
        warn('Stopping already: waiting for the work that runs and the traces; this signal is ignored.');
        return;
      }
      stopping = true;
      void stopWithin(stop, timeoutMs, warn).then(async (code) => {
        await flush();
        resolve();
        exit(code);
      });
    };
    signals.on('SIGINT', onSignal);
    signals.on('SIGTERM', onSignal);
  });
}
