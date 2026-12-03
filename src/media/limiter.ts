// Bounds the sharp work of this process: at most MAX_RUNNING decodes/encodes
// at once, and the source pixels they decode together never exceed
// PIXEL_BUDGET (the default per-image pixel limit). So the peak decoded
// memory is the one of a single largest allowed image, as when everything ran
// one at a time, while ordinary images run several at once. First come, first
// served: a large image is not starved by small ones behind it.
import os from 'node:os';

export const PIXEL_BUDGET = 40_000_000;
// sharp runs on libuv's thread pool (4 threads by default); more would only queue there.
const MAX_RUNNING = Math.max(1, Math.min(4, os.availableParallelism() - 1));

const queue: Array<{ weight: number; start: () => void }> = [];
let running = 0;
let pixels = 0;

function dispatch(): void {
  while (queue.length > 0 && running < MAX_RUNNING && (running === 0 || pixels + queue[0].weight <= PIXEL_BUDGET)) {
    const next = queue.shift();
    if (!next) return;
    running++;
    pixels += next.weight;
    next.start();
  }
}

/** Runs `fn` once a slot and `sourcePixels` of the budget are free (an image above the budget runs alone). */
export async function withPixelBudget<T>(sourcePixels: number, fn: () => Promise<T>): Promise<T> {
  const weight = Math.min(Math.max(1, sourcePixels), PIXEL_BUDGET);
  await new Promise<void>((start) => {
    queue.push({ weight, start });
    dispatch();
  });
  try {
    return await fn();
  } finally {
    running--;
    pixels -= weight;
    dispatch();
  }
}
