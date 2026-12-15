// Scratch space of a build (design §8.4): nothing in it is authoritative. On Ctrl-C or SIGTERM the build removes
// its private work folder and its private staging folder before the process ends, so an interrupted build leaves
// no output and no scratch; a SIGKILL cannot be caught and may leave both, private (0700), never read again.
import { rmSync } from 'node:fs';

const SIGNALS = { SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Watches for an interruption from before the first scratch path is made: `paths` is read when the signal comes,
 * so a path added later is removed too. Returns the function that stops watching (after cleanup).
 */
export function onInterrupt(paths: string[]): () => void {
  const handlers = Object.entries(SIGNALS).map(([signal, code]) => {
    const handler = () => {
      for (const p of paths) removeQuietly(p);
      process.exit(code);
    };
    process.once(signal, handler);
    return [signal, handler] as const;
  });
  return () => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
}

function removeQuietly(p: string): void {
  try {
    rmSync(p, { recursive: true, force: true });
  } catch {
    process.stderr.write(`could not remove ${p}\n`);
  }
}
