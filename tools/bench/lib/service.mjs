// The bench server's process: stop (graceful), start and wait until it answers, restart for a cold start.
// Each one acts on the `foliwake` service of this run's Compose project only.
import { compose } from './compose.mjs';
import { docker } from './docker.mjs';
import { request } from './http.mjs';

const READY_TIMEOUT_MS = 180_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the server answers HTTP on its port (any answer: the bare address answers 404). */
export async function waitServing(run) {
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
  await compose(run, ['stop', '--timeout', '60', 'foliwake'], { timeoutMs: 120_000 });
}

/** Starts the server and waits until it answers. */
export async function startService(run) {
  await compose(run, ['start', 'foliwake'], { timeoutMs: 120_000 });
  await waitServing(run);
}

/** A cold start of the process (its in-memory caches gone; the OS page cache is not dropped). */
export async function restartService(run) {
  await stopService(run);
  await startService(run);
}

/** The service container's resident memory as `docker stats` reports it, in MiB. */
export async function serviceMemory(run) {
  const id = (await compose(run, ['ps', '-q', 'foliwake'])).trim();
  const text = await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', id]);
  const match = /([\d.]+)\s*([KMG]i?B)/.exec(text);
  if (!match) return null;
  const scale = { KiB: 1 / 1024, KB: 1 / 1024, MiB: 1, MB: 1, GiB: 1024, GB: 1024 }[match[2]] ?? 1;
  return Number(match[1]) * scale;
}
