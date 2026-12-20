// The two collectors of a run (collect.mjs), each a Node process in its own process group. Each has a hard
// deadline: SIGTERM, then SIGKILL after a grace period. Playwright starts the browser in a group of its own, so
// after a collector exits its browser's group (named in its work folder, fields.mjs) is killed too. When one
// collector fails in any way, the other is stopped the same way; both have exited before the caller removes
// their work folders.
import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { BROWSER_PID_FILE } from './fields.mjs';

const GRACE_MS = 5_000;
/** The end of a collector's error output kept for the report. */
const STDERR_TAIL = 16 * 1024;
const CANCELLED = 'stopped because the other engine failed';

/**
 * Sends `signal` to the process group led by `pid`, if any of it is left. ESRCH: the group is gone. EPERM: on
 * macOS, a group whose members have all exited but are not yet reaped (the harness only signals its own groups).
 */
function signalGroupOf(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
}

const signalGroup = (child, signal) => signalGroupOf(child.pid, signal);

/** Kills what is left of the browser a collector started (its PID file is absent if it started none). */
async function killBrowser(workDir) {
  const text = await readFile(path.join(workDir, BROWSER_PID_FILE), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const pid = Number(text);
  if (text !== null && Number.isInteger(pid) && pid > 0) signalGroupOf(pid, 'SIGKILL');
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

async function runCollector({ script, sitesFile, timeoutMs, graceMs, controller }, { name, root, workDir, out }) {
  const args = [root, sitesFile, workDir, out];
  const result = await runNode(script, args, { timeoutMs, graceMs, signal: controller.signal });
  await killBrowser(workDir);
  if (result.ok) return JSON.parse(await readFile(out, 'utf8'));
  const failure = new Error(`the ${name} engine (${root}) failed: ${result.reason}\n${result.stderr}`.trim());
  failure.cancelled = result.reason === CANCELLED;
  throw failure;
}

/** One engine's snapshot; any failure, its own or reading its output, stops the other collector. */
async function collectOne(context, [name, root]) {
  try {
    const workDir = path.join(context.runDir, name);
    await mkdir(workDir);
    return await runCollector(context, { name, root, workDir, out: path.join(context.runDir, `${name}.json`) });
  } catch (error) {
    context.controller.abort();
    throw error;
  }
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
