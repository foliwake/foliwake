// The bench server's process: stop (graceful), start and wait until the run's own container serves its
// port, restart for a cold start. Each one acts on the `foliwake` service of this run's Compose project only,
// after its ownership is verified.
import { compose } from './compose.mjs';
import { docker } from './docker.mjs';
import { request } from './http.mjs';
import { assertEndpoint, assertOwned, serviceContainerOf } from './ownership.mjs';

const READY_TIMEOUT_MS = 180_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the run's container serves the port and answers HTTP (any answer: the bare address is 404). */
export async function waitServing(run) {
  await assertEndpoint(run);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const answer = await request(run.port, `${run.origin}/`, { timeoutMs: 5_000 }).catch(() => null);
    if (answer) return;
    if (Date.now() > deadline) throw new Error('the bench server did not answer after its start');
    await sleep(250);
  }
}

/** Stops the server gracefully (it finishes the requests it is answering), with a hard limit. */
export async function stopService(run) {
  await assertOwned(run, 'to stop the service');
  await compose(run, ['stop', '--timeout', '60', 'foliwake'], { timeoutMs: 120_000 });
}

/** Starts the server and waits until it answers. */
export async function startService(run) {
  await assertOwned(run, 'to start the service');
  await compose(run, ['start', 'foliwake'], { timeoutMs: 120_000 });
  await waitServing(run);
}

/** Starts the run's own service when it is stopped (after a stop in the middle of a checkpoint). */
export async function ensureRunning(run) {
  const service = (await assertOwned(run, 'to resume')).service;
  if (!service.State?.Running) await startService(run);
}

/** A cold start of the process (its in-memory caches gone; the OS page cache is not dropped). */
export async function restartService(run) {
  await stopService(run);
  await startService(run);
}

/** The service container's memory use as `docker stats` reports it (cgroup usage, not process RSS), MiB. */
export async function containerMemory(run) {
  const text = await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', serviceContainerOf(run)]);
  const match = /([\d.]+)\s*([KMG]i?B)/.exec(text);
  if (!match) return null;
  const scale = { KiB: 1 / 1024, KB: 1 / 1024, MiB: 1, MB: 1, GiB: 1024, GB: 1024 }[match[2]] ?? 1;
  return Number(match[1]) * scale;
}
