// The two collectors of a run (collect.mjs), each a Node process in its own process group, so stopping it also
// stops the browser it started. Each has a hard deadline: SIGTERM, then SIGKILL after a grace period. When one
// fails, the other is stopped the same way; both have exited before the caller removes their work folders.
import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const GRACE_MS = 5_000;
/** The end of a collector's error output kept for the report. */
const STDERR_TAIL = 16 * 1024;
const CANCELLED = 'stopped because the other engine failed';

/** Sends `signal` to the process group of `child` (the collector and its browser), if any of it is left. */
function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function stopper(child, graceMs) {
  const state = { reason: null, killer: null };
  const stop = (reason) => {
    if (state.reason !== null) return;
    state.reason = reason;
    signalGroup(child, 'SIGTERM');
    state.killer = setTimeout(() => signalGroup(child, 'SIGKILL'), graceMs);
  };
  return { state, stop };
}

function waitForExit(child, { state, deadline, signal, onAbort }) {
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL);
  });
  child.on('exit', () => signalGroup(child, 'SIGKILL')); // what the collector left of its group
  return new Promise((resolve) => {
    const settle = (reason) => {
      clearTimeout(deadline);
      clearTimeout(state.killer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ok: reason === null, reason, stderr: stderr.trim() });
    };
    child.on('error', (error) => settle(error.message));
    child.on('close', (code, killedBy) => settle(state.reason ?? (code === 0 ? null : `exit ${code ?? killedBy}`)));
  });
}

/**
 * Runs `node <script> ...args` under a hard deadline; `signal` stops it early. Resolves after it has exited:
 * { ok, reason, stderr }.
 */
export function runNode(script, args, { timeoutMs, graceMs = GRACE_MS, signal }) {
  const child = spawn(process.execPath, [script, ...args], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const { state, stop } = stopper(child, graceMs);
  const deadline = setTimeout(() => stop(`timed out after ${timeoutMs / 1000} s`), timeoutMs);
  const onAbort = () => stop(CANCELLED);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return waitForExit(child, { state, deadline, signal, onAbort });
}

async function collectOne({ script, runDir, sitesFile, timeoutMs, graceMs, controller }, [name, root]) {
  const workDir = path.join(runDir, name);
  const out = path.join(runDir, `${name}.json`);
  await mkdir(workDir);
  const result = await runNode(script, [root, sitesFile, workDir, out], {
    timeoutMs,
    graceMs,
    signal: controller.signal,
  });
  if (result.ok) return JSON.parse(await readFile(out, 'utf8'));
  controller.abort();
  const failure = new Error(`the ${name} engine (${root}) failed: ${result.reason}\n${result.stderr}`.trim());
  failure.cancelled = result.reason === CANCELLED;
  throw failure;
}

/**
 * The snapshots of the `before` and `after` engines, collected at once under `runDir` (the caller removes it).
 * Throws the first real failure once both collectors have exited.
 */
export async function collectBoth({ script, runDir, sitesFile, engines, timeoutMs, graceMs = GRACE_MS }) {
  const context = { script, runDir, sitesFile, timeoutMs, graceMs, controller: new AbortController() };
  const settled = await Promise.allSettled(Object.entries(engines).map((engine) => collectOne(context, engine)));
  const failures = settled.filter((result) => result.status === 'rejected').map((result) => result.reason);
  if (failures.length > 0) throw failures.find((failure) => !failure.cancelled) ?? failures[0];
  return settled.map((result) => result.value);
}
