// Both Workers of packages/worker-origin in the local Workers runtime (workerd), started by the pinned Wrangler
// from the bundles that packages/worker-origin/scripts/build.mjs makes: the files a deployment uploads.
// Nothing is deployed and no account is asked for.
import '../isolate-ledger.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { wranglerCommand } from '../../packages/worker-origin/scripts/wrangler.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKER_DIR = path.join(REPO, 'packages/worker-origin');
const BUILD_TIMEOUT_MS = 180_000;
const START_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 10_000;
const END_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const READY = /Ready on (http:\/\/[^\s]+)/;
// Test values of a store that exists only in this process.
const STORE_KEY = { S3_ACCESS_KEY_ID: 'example-access', S3_SECRET_ACCESS_KEY: 'example-secret' };
const RUNTIME = { compatibility_date: '2026-10-01', compatibility_flags: ['nodejs_compat'], no_bundle: true };

/** No report to Cloudflare, no banner with its update check, and no file outside `dir`. */
function quietWrangler(dir) {
  return {
    ...process.env,
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_HIDE_BANNER: 'true',
    WRANGLER_LOG_PATH: path.join(dir, 'logs'),
    WRANGLER_REGISTRY_PATH: path.join(dir, 'registry'),
  };
}

function waitForExit(child, ms, what) {
  const timedOut = AbortSignal.timeout(ms);
  return once(child, 'exit', { signal: timedOut }).catch((error) => {
    throw new Error(`${what} did not end within ${ms} ms`, { cause: error });
  });
}

function stopGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

/** A process in a group of its own, so that stopping it also stops what it started; `log()`: what it printed. */
function startInGroup(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stderr.on('data', (chunk) => output.push(chunk));
  return { child, log: () => Buffer.concat(output).toString('utf8') };
}

async function bundleWorkers(env) {
  const script = path.join(WORKER_DIR, 'scripts/build.mjs');
  const { child, log } = startInGroup(process.execPath, [script], { cwd: REPO, env });
  try {
    const [status] = await waitForExit(child, BUILD_TIMEOUT_MS, 'the build of the Workers');
    if (status !== 0) throw new Error(`the build of the Workers failed:\n${log()}`);
  } finally {
    stopGroup(child);
  }
}

function workerConfigs({ store, site, tokenIssuer, tokenKeys, liveUrl }) {
  const shared = { SITE: site, EMERGENCY_DENY: '[]', TOKEN_ISSUER: tokenIssuer, TOKEN_PUBLIC_JWK: tokenKeys };
  const storeVars = { S3_ENDPOINT: store.endpoint, S3_BUCKET: store.bucket, S3_REGION: 'us-east-1', ...STORE_KEY };
  const broker = {
    name: 'broker',
    main: path.join(WORKER_DIR, 'dist/broker/broker.js'),
    ...RUNTIME,
    vars: { ...shared, ...storeVars },
  };
  const delivery = {
    name: 'delivery',
    main: path.join(WORKER_DIR, 'dist/delivery/index.js'),
    ...RUNTIME,
    services: [{ binding: 'READ_BROKER', service: broker.name }],
    vars: { ...shared, CACHE_HOST: 'origin.example.com', LIVE_URL: liveUrl },
  };
  return { delivery, broker };
}

async function writeConfigs(dir, configs) {
  const files = [];
  for (const [name, config] of Object.entries(configs)) {
    const file = path.join(dir, name, 'wrangler.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
    files.push(file);
  }
  return files;
}

/** The first configuration is the Worker that listens; the other is reached by its service binding. */
function devArguments(dir, configFiles) {
  const configs = configFiles.flatMap((file) => ['--config', file]);
  const listen = ['--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0'];
  const local = ['--local', '--persist-to', path.join(dir, 'state'), '--show-interactive-dev-session=false'];
  return ['dev', ...configs, ...listen, ...local];
}

/** Stops the group when this process ends, also by a signal; returns how to forget it again. */
function stopWithThisProcess(child) {
  const atExit = () => stopGroup(child);
  const atSignal = (signal) => {
    stopGroup(child);
    process.kill(process.pid, signal);
  };
  process.once('exit', atExit);
  for (const signal of END_SIGNALS) process.once(signal, atSignal);
  return () => {
    process.off('exit', atExit);
    for (const signal of END_SIGNALS) process.off(signal, atSignal);
  };
}

/** Wrangler and the runtime it starts. */
function startWrangler(dir, configFiles, env) {
  const { command, prefix } = wranglerCommand();
  const { child, log } = startInGroup(command, [...prefix, ...devArguments(dir, configFiles)], { cwd: dir, env });
  const forget = stopWithThisProcess(child);
  const stop = async () => {
    forget();
    stopGroup(child);
    if (child.exitCode === null && child.signalCode === null) await waitForExit(child, STOP_TIMEOUT_MS, 'Wrangler');
  };
  return { child, stop, log };
}

/** The address Wrangler says it listens on; fails with its output when it ends or says nothing in time. */
function addressOf({ child, log }) {
  return new Promise((resolve, reject) => {
    const fail = (why) => reject(new Error(`Wrangler ${why}:\n${log()}`));
    const timer = setTimeout(() => fail(`was not ready within ${START_TIMEOUT_MS} ms`), START_TIMEOUT_MS);
    const look = () => {
      const found = READY.exec(log());
      if (!found) return;
      clearTimeout(timer);
      resolve(new URL(found[1]));
    };
    child.stdout.on('data', look);
    child.once('error', (error) => fail(`did not start (${error.message})`));
    child.once('exit', (status) => fail(`ended with status ${status}`));
  });
}

/**
 * Bundles both Workers and starts them over `store` ({ endpoint, bucket }); `port` is where delivery listens and
 * `log()` what Wrangler and the Workers printed. Stopped, with everything it wrote, when the test `t` ends.
 */
export async function startWorkers(t, settings) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-workers-runtime-'));
  let wrangler = null;
  t.after(async () => {
    await wrangler?.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const env = quietWrangler(dir);
  await bundleWorkers(env);
  const configFiles = await writeConfigs(dir, workerConfigs(settings));
  wrangler = startWrangler(dir, configFiles, env);
  const address = await addressOf(wrangler);
  return { port: Number(address.port), log: wrangler.log };
}
