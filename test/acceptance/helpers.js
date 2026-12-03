// Acceptance helpers: run the real CLI in a disposable workspace against the
// real local store, with its own bucket and state directory.
import '../isolate-ledger.js';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';

import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { PROJECT_ROOT, createWorkspace } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');

export const SKIP_STORE = process.env.FOLIWAKE_SKIP_STORE === '1' ? 'FOLIWAKE_SKIP_STORE=1: acceptance needs the store' : false;

export async function createAcceptanceEnv({ rescanIntervalMs = 1500, endpoint, store = true, site = {} } = {}) {
  const workspace = await createWorkspace();
  const env = {
    ...process.env,
    FOLIWAKE_SETTLE_DELAY_MS: '50',
    FOLIWAKE_RESCAN_INTERVAL_MS: String(rescanIntervalMs),
    NODE_NO_WARNINGS: '1',
  };
  const { file, config } = await writeSiteConfig(workspace.cwd, { bucket: `foliwake-test-acc-${randomBytes(4).toString('hex')}`, endpoint, env, ...site });
  env.FOLIWAKE_CONFIG = file;
  try {
    if (store) await ensureBucket(createS3Store(config.store));
  } catch (error) {
    await workspace.remove();
    throw new Error(`The local store is not reachable at ${config.store.endpoint}. Run \`pnpm store:up\` (or set FOLIWAKE_SKIP_STORE=1). Cause: ${error.message}`);
  }
  const processes = new Set();

  async function cli(...args) {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], { cwd: workspace.cwd, env });
      return { code: 0, stdout, stderr };
    } catch (error) {
      return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
    }
  }

  async function cliJson(...args) {
    const result = await cli(...args, '--json');
    if (result.code !== 0) throw new Error(`foliwake ${args.join(' ')} failed (${result.code}):\n${result.stdout}${result.stderr}`);
    return JSON.parse(result.stdout);
  }

  // Starts a long-running command and resolves once every label's URL is printed.
  async function start(args, labels, extraEnv = {}) {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: workspace.cwd, env: { ...env, ...extraEnv } });
    processes.add(child);
    const output = { stdout: '', stderr: '' };
    child.stdout.on('data', (chunk) => (output.stdout += chunk));
    child.stderr.on('data', (chunk) => (output.stderr += chunk));
    const urls = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`foliwake ${args.join(' ')} did not start:\n${output.stdout}${output.stderr}`)), 20000);
      const check = () => {
        const found = {};
        for (const label of labels) {
          // `serve` prints the site id between the label and the URL.
          const match = output.stdout.match(new RegExp(`^${label}:?\\s+(?:local\\s+)?(https?://(?:127\\.0\\.0\\.1|localhost):\\d+)`, 'm'));
          if (match) found[label] = match[1];
        }
        if (Object.keys(found).length === labels.length) {
          clearTimeout(timer);
          resolve(found);
        }
      };
      child.stdout.on('data', check);
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`foliwake ${args.join(' ')} exited with ${code}:\n${output.stdout}${output.stderr}`));
      });
    });
    const stop = () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', resolve);
        child.kill('SIGTERM');
      }).then(() => processes.delete(child));
    // Resolves when `pattern` appears in stderr after this call; returns elapsed ms.
    const waitForStderr = (pattern, timeoutMs) => {
      const from = output.stderr.length;
      const startedAt = Date.now();
      return new Promise((resolve, reject) => {
        const poll = setInterval(() => {
          if (pattern.test(output.stderr.slice(from))) {
            clearInterval(poll);
            resolve(Date.now() - startedAt);
          } else if (Date.now() - startedAt > timeoutMs) {
            clearInterval(poll);
            reject(new Error(`Timed out waiting for ${pattern}. stderr:\n${output.stderr.slice(from)}`));
          }
        }, 50);
      });
    };
    return { urls, output, stop, waitForStderr };
  }

  async function dispose() {
    for (const child of processes) child.kill('SIGTERM');
    if (store) await deleteTestBucket(config.store).catch(() => {});
    await workspace.remove();
  }

  return { workspace, env, config, cli, cliJson, start, dispose };
}

// All image URLs referenced by an HTML page (src and every srcset candidate).
export function imageUrls(html) {
  const urls = new Set();
  for (const match of html.matchAll(/<img [^>]*>/g)) {
    const tag = match[0];
    const src = /\ssrc="([^"]+)"/.exec(tag);
    if (src) urls.add(src[1]);
    const srcset = /\ssrcset="([^"]+)"/.exec(tag);
    if (srcset) for (const candidate of srcset[1].split(',')) urls.add(candidate.trim().split(/\s+/)[0]);
  }
  return [...urls];
}

// A private SeaweedFS container (same image and config as docker-compose.yml)
// on a free loopback port, so a test can stop and restart "the store"
// without touching the shared one.
export async function startDedicatedStore() {
  const run = (...args) => promisify(execFile)('docker', args);
  const net = await import('node:net');
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  const name = `foliwake-test-store-${randomBytes(4).toString('hex')}`;
  await run(
    'run', '-d', '--name', name, '-p', `127.0.0.1:${port}:8333`,
    '-v', `${path.join(PROJECT_ROOT, 'config/seaweedfs/s3.json')}:/etc/seaweedfs/s3.json:ro`,
    'chrislusf/seaweedfs:4.48', 'server', '-dir=/data', '-ip=127.0.0.1', '-ip.bind=0.0.0.0',
    '-master.volumeSizeLimitMB=64', '-volume.max=0', '-s3', '-s3.port=8333', '-s3.config=/etc/seaweedfs/s3.json',
  );
  const endpoint = `http://127.0.0.1:${port}`;
  const ready = async () => {
    const deadline = Date.now() + 60000;
    for (;;) {
      try {
        const store = createS3Store({ ...localStoreConfig(), endpoint, bucket: `foliwake-test-ready-${randomBytes(3).toString('hex')}` });
        await ensureBucket(store);
        return;
      } catch (error) {
        if (Date.now() > deadline) throw new Error(`Dedicated store did not become ready: ${error.message}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  };
  await ready();
  return {
    endpoint,
    stop: () => run('stop', '-t', '1', name),
    start: async () => {
      await run('start', name);
      await ready();
    },
    remove: () => run('rm', '-f', name).catch(() => {}),
  };
}
