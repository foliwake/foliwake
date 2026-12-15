// Delivery scenarios on the Docker origin (no Varnish in the package: every number is the bypass case).
//   C  cold: each reserved key from its own cold start of the process, its answer checked;
//   D  warm: the same keys again, many times; closed-loop concurrency over a warmed page mix; an open-loop
//      run at a fixed arrival rate; bursts of 100 requests for one key and for 100 distinct keys, each burst
//      on a cold process (coalescing apart from parallelism);
//   E  the walk at depth: at each kept depth checkpoint, the oldest-only image (a walk to the bottom of the
//      chain) and a never-published image (a walk of the whole chain, then 404), each from a restore.
// Every answer is checked against its key's history; a failed request is a wrong answer too.
import { correct } from './keys.mjs';
import { request } from './http.mjs';
import { containerMemory, restartService } from './service.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One request for `key` on live: its times, size and whether the answer is right; never throws. */
export async function fetchKey(ctx, key) {
  try {
    const response = await request(ctx.port, `${ctx.liveBase}${key.path}`);
    return {
      key: key.name,
      status: response.status,
      ttfbMs: response.ttfbMs,
      totalMs: response.totalMs,
      bytes: response.bytes,
      correct: correct(key, response),
    };
  } catch (error) {
    return { key: key.name, error: error.message, correct: false };
  }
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

/** Every key once (not timed): the warm state the warm scenarios start from. Its answers are checked too. */
export async function warmUp(ctx, keys) {
  const samples = [];
  for (const key of keys) samples.push(await fetchKey(ctx, key));
  return samples;
}

/** D (warm): each key `count` times in a row on a warm process (warmUp first). */
export async function warmKeys(ctx, keys, count) {
  const out = {};
  for (const key of keys) {
    const samples = [];
    for (let i = 0; i < count; i++) samples.push(await fetchKey(ctx, key));
    out[key.name] = samples;
  }
  return out;
}

/** D (closed loop): `clients` clients sharing `total` requests over `keys`, each waiting for its answer. */
export async function closedLoop(ctx, keys, clients, total) {
  let next = 0;
  const samples = [];
  const started = performance.now();
  async function client() {
    while (next < total) samples.push(await fetchKey(ctx, keys[next++ % keys.length]));
  }
  await Promise.all(Array.from({ length: clients }, client));
  const wallMs = performance.now() - started;
  return { clients, total, wallMs, throughput: (total / wallMs) * 1000, samples };
}

/** D (open loop): `total` requests sent at `rate` per second whatever the answers' speed. */
export async function openLoop(ctx, keys, rate, total) {
  const started = performance.now();
  const pending = [];
  for (let i = 0; i < total; i++) {
    const due = started + (i * 1000) / rate;
    await sleep(Math.max(0, due - performance.now()));
    pending.push(fetchKey(ctx, keys[i % keys.length]));
  }
  const samples = await Promise.all(pending);
  const wallMs = performance.now() - started;
  return { rate, total, wallMs, throughput: (total / wallMs) * 1000, samples };
}

/** D (burst): all of `keys` at once on a cold process: the burst's wall time and each answer. */
export async function burst(ctx, keys) {
  await restartService(ctx.run);
  const started = performance.now();
  const samples = await Promise.all(keys.map((key) => fetchKey(ctx, key)));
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
        samples.push({ rep, depth: checkpoint.depth, ...answer, containerMemoryMiB: await containerMemory(ctx.run) });
      }
    }
  }
  return samples;
}
