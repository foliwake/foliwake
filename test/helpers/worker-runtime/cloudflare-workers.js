// Stand-in for `cloudflare:workers` (register.js): the environment the test set, and background work kept going.
export const env = globalThis.__foliwakeWorkerEnv ?? {};

const pending = new Set();

/** Work after the response; a test may wait for it with `settled()`. */
export function waitUntil(promise) {
  const kept = Promise.resolve(promise).finally(() => pending.delete(kept));
  pending.add(kept);
}

/** Resolves once every `waitUntil` so far has ended. */
export async function settled() {
  while (pending.size > 0) await Promise.allSettled([...pending]);
}

export class WorkerEntrypoint {
  constructor(ctx, workerEnv) {
    this.ctx = ctx;
    this.env = workerEnv;
  }
}
