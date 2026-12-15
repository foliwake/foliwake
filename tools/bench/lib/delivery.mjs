// Delivery scenarios on the Docker origin (no Varnish in the package: every number is the bypass case).
//   C  cold: each reserved key from its own cold start of the process, its answer checked;
//   D  warm: the same keys again, many times; closed-loop concurrency over a page mix; bursts of 100
//      requests for one key and for 100 distinct keys, each burst on a cold process (coalescing apart
//      from parallelism);
//   E  the walk at depth: at each kept depth checkpoint, the oldest-only image (a walk to the bottom of the
//      chain) and a never-published image (a walk of the whole chain, then 404), each from a restore.
import { correct } from './keys.mjs';
import { request } from './http.mjs';
import { restartService, serviceMemory } from './service.mjs';

/** One request for `key` on live: its times, size and whether the answer is right. */
export async function fetchKey(ctx, key) {
  const response = await request(ctx.port, `${ctx.liveBase}${key.path}`);
  return {
    key: key.name,
    status: response.status,
    ttfbMs: response.ttfbMs,
    totalMs: response.totalMs,
    bytes: response.bytes,
    correct: correct(key, response),
  };
}

/** C: every key, `reps` times, each request the first after a restart. */
export async function coldKeys(ctx, keys, reps) {
  const samples = [];
  for (let rep = 0; rep < reps; rep++) {
    for (const key of keys) {
      await restartService(ctx.run);
      samples.push({ rep, ...(await fetchKey(ctx, key)) });
    }
  }
  return samples;
}

/** D (warm): each key `count` times in a row on a warm process. */
export async function warmKeys(ctx, keys, count) {
  const out = {};
  for (const key of keys) {
    await fetchKey(ctx, key);
    const samples = [];
    for (let i = 0; i < count; i++) samples.push(await fetchKey(ctx, key));
    out[key.name] = samples;
  }
  return out;
}

/** D (concurrency): `clients` closed-loop clients sharing `total` requests over `keys`. */
export async function closedLoop(ctx, keys, clients, total) {
  let next = 0;
  const samples = [];
  const started = performance.now();
  async function client() {
    while (next < total) {
      const key = keys[next++ % keys.length];
      samples.push(
        await fetchKey(ctx, key).catch((error) => ({ key: key.name, error: String(error), correct: false })),
      );
    }
  }
  await Promise.all(Array.from({ length: clients }, client));
  const wallMs = performance.now() - started;
  return { clients, total, wallMs, throughput: (total / wallMs) * 1000, samples };
}

/** D (burst): all of `keys` at once on a cold process: the burst's wall time and each answer. */
export async function burst(ctx, keys) {
  await restartService(ctx.run);
  const started = performance.now();
  const samples = await Promise.all(keys.map((key) => fetchKey(ctx, key).catch((error) => ({ error: String(error) }))));
  return { requests: keys.length, wallMs: performance.now() - started, samples };
}

/** E: per depth checkpoint and repetition, a restored (cold) process answering one walking key. */
export async function walkAtDepth(ctx, { checkpoints, keys, reps, restore }) {
  const samples = [];
  for (let rep = 0; rep < reps; rep++) {
    for (const checkpoint of checkpoints) {
      for (const key of keys) {
        await restore(checkpoint);
        const answer = await fetchKey(ctx, key);
        samples.push({ rep, depth: checkpoint.depth, ...answer, memoryMiB: await serviceMemory(ctx.run) });
      }
    }
  }
  return samples;
}
