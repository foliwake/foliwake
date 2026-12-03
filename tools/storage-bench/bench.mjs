#!/usr/bin/env node
// W7 storage latency benchmark (speed work package 2026-10-24). MEASUREMENT TOOL ONLY:
// no engine code, no publication state, no production bucket, no purge target.
//
//   node tools/build.mjs --if-stale
//   node tools/storage-bench/bench.mjs [--profiles direct,proxy-0,sim-rtt100,...] [--reps 5]
//        [--seq 20] [--concurrency 1,4,8,16] [--idle-ms 5000] [--out results.json]
//   node tools/storage-bench/bench.mjs --target remote --profiles direct   (pending owner authorisation)
//
// Every repetition runs in a fresh Node process (cold connection pool). Local runs use a fresh
// `foliwake-test-w7-*` bucket on the local SeaweedFS, deleted at the end; `sim-*` profiles route
// through tools/storage-bench/proxy.mjs and are SIMULATED latency. A remote run needs the
// environment variables named in target.mjs (REMOTE_ENV) and writes only under its own
// `foliwake-bench/<date>-<random>/` prefix, which it deletes afterwards. No credential, endpoint
// host or key is printed or stored.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { distribution } from './instrument.mjs';
import { startStoreProxy } from './proxy.mjs';
import { LOCAL_BUCKET_PREFIX, REMOTE_ENV, cleanupTarget, describeTarget, listKeys, newRunPrefix, remoteConfigFromEnv } from './target.mjs';

// Values that must never appear in output (remote endpoint, bucket, keys); filled at start-up.
const SECRETS = [];
export function redact(text, secrets = SECRETS) {
  let out = String(text);
  for (const value of secrets) if (value) out = out.split(value).join('(redacted)');
  return out;
}
function rememberSecrets(config) {
  if (!config) return;
  const host = (() => {
    try {
      return new URL(config.endpoint).host;
    } catch {
      return null;
    }
  })();
  SECRETS.push(config.endpoint, host, config.bucket, config.accessKeyId, config.secretAccessKey);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(HERE, '../../dist');

/** Network profiles. Every `sim-*` result is SIMULATED (proxy-injected) latency on a local store. */
export const PROFILES = Object.freeze({
  direct: { proxy: null, note: 'real local SeaweedFS, no proxy' },
  'proxy-0': { proxy: { rttMs: 0 }, note: 'proxy with no injected delay (proxy overhead control)' },
  'sim-rtt20': { proxy: { rttMs: 20, jitterMs: 2, handshakeRtts: 2 }, note: 'SIMULATED 20 ms RTT (nearby region), +2 RTT per new connection' },
  'sim-rtt100': { proxy: { rttMs: 100, jitterMs: 10, handshakeRtts: 2 }, note: 'SIMULATED 100 ms RTT, +2 RTT per new connection' },
  'sim-rtt450': { proxy: { rttMs: 450, jitterMs: 50, handshakeRtts: 2 }, note: 'SIMULATED 450 ms RTT, anchored to the low end of 4 hosted R2 GETs (416–1040 ms); not a model of R2' },
  'sim-rtt100-bw50': { proxy: { rttMs: 100, jitterMs: 10, handshakeRtts: 2, bandwidthBps: 50e6 }, note: 'SIMULATED 100 ms RTT + 50 Mbit/s per transfer' },
  'sim-rtt100-noreuse': { proxy: { rttMs: 100, jitterMs: 10, handshakeRtts: 2, closeConnections: true }, note: 'SIMULATED 100 ms RTT, server closes every connection (no-reuse counterfactual)' },
  'sim-rtt100-throttle': { proxy: { rttMs: 100, jitterMs: 10, handshakeRtts: 2, throttleSameKeyWrites: true }, note: 'SIMULATED 100 ms RTT + 429 for overlapping PUTs to one key (model of the R2 behaviour named in s3.ts; real R2 frequency unmeasured)' },
});

function parseArgs(argv) {
  const get = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
  };
  return {
    worker: argv.includes('--worker'),
    target: get('target', 'local'),
    profiles: get('profiles', 'direct,proxy-0,sim-rtt20,sim-rtt100,sim-rtt450,sim-rtt100-bw50,sim-rtt100-noreuse,sim-rtt100-throttle').split(','),
    reps: Number(get('reps', 5)),
    seq: Number(get('seq', 20)),
    concurrency: get('concurrency', '1,4,8,16').split(',').map(Number),
    idleMs: Number(get('idle-ms', 5000)),
    skip: get('skip', '').split(',').filter(Boolean),
    out: get('out', null),
    seqFor: get('seq-for', ''), // e.g. "sim-rtt450=10"
  };
}

// The local store of docker-compose.yml (test values only); FOLIWAKE_S3_* point elsewhere.
function localStore(env = process.env) {
  return {
    endpoint: env.FOLIWAKE_S3_ENDPOINT ?? 'http://127.0.0.1:8333',
    bucket: env.FOLIWAKE_S3_BUCKET ?? 'foliwake',
    region: env.FOLIWAKE_S3_REGION ?? 'us-east-1',
    accessKeyId: env.FOLIWAKE_S3_ACCESS_KEY ?? 'foliwake-local-access',
    secretAccessKey: env.FOLIWAKE_S3_SECRET_KEY ?? 'foliwake-local-secret-not-for-production',
    timeoutMs: Number(env.FOLIWAKE_S3_TIMEOUT_MS ?? 10000),
  };
}

async function engine() {
  const [{ createS3Store, ensureBucket, checkStoreCapabilities, putImmutable }, { createPrefixedStore }] = await Promise.all([
    import(path.join(DIST, 'store/index.js')),
    import(path.join(DIST, 'store/prefixed.js')),
  ]);
  // W0's store-metrics collector (src/store/metrics.ts, speed-w0-w2-setup 7c874d9+), when the
  // built tree has it: used as an independent cross-check of this tool's own counts.
  const createStoreMetrics = await import(path.join(DIST, 'store/metrics.js')).then((m) => m.createStoreMetrics ?? null, () => null);
  return { createS3Store, ensureBucket, checkStoreCapabilities, putImmutable, createPrefixedStore, createStoreMetrics };
}

// ---------------------------------------------------------------------------- worker

async function workerMain() {
  const job = JSON.parse(process.env.FOLIWAKE_BENCH_WORKER);
  const deps = await engine();
  let config;
  if (job.kind === 'local') config = localStore();
  else {
    const remote = remoteConfigFromEnv();
    if (remote.refused) throw new Error(remote.refused);
    config = remote.config;
    rememberSecrets(config);
  }
  config = { ...config, bucket: job.bucket ?? config.bucket };
  const { runRepetition } = await import('./scenarios.mjs');
  const result = await runRepetition(deps, { config, endpoint: job.endpoint, prefix: job.prefix, coldKey: job.coldKey, options: job.options });
  process.stdout.write(`W7RESULT ${JSON.stringify(result)}\n`);
}

function runWorker(job) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker'], { env: { ...process.env, FOLIWAKE_BENCH_WORKER: JSON.stringify(job) }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('error', reject);
    child.on('exit', (code) => {
      const line = out.split('\n').find((l) => l.startsWith('W7RESULT '));
      if (code !== 0 || !line) reject(new Error(`worker exited ${code}`));
      else resolve(JSON.parse(line.slice('W7RESULT '.length)));
    });
  });
}

// ---------------------------------------------------------------------------- aggregation

/** Per profile × window label: wall-time samples (one per repetition) + pooled per-op samples. */
export function aggregate(reps) {
  const byLabel = new Map();
  for (const [rep, result] of reps.entries()) {
    for (const w of result.windows) {
      if (!byLabel.has(w.label)) byLabel.set(w.label, { group: w.group, label: w.label, reps: [] });
      byLabel.get(w.label).reps.push({ rep, ...w });
    }
  }
  return [...byLabel.values()].map(({ group, label, reps: rs }) => {
    const counts = (k) => [...new Set(rs.map((r) => JSON.stringify(r[k])))];
    const median = (v) => distribution(v, { keepSamples: false }).median;
    return {
      group,
      label,
      wallMs: distribution(rs.map((r) => r.wallMs)),
      opMs: distribution(rs.flatMap((r) => r.opMs), { keepSamples: false }),
      opMedianPerRep: rs.map((r) => median(r.opMs)),
      logicalOps: counts('logicalOps').map(Number),
      physicalRequests: rs.map((r) => r.physicalRequests),
      physicalRetries: rs.map((r) => r.physicalRetries),
      throttled429: rs.map((r) => r.throttled429),
      backoffMs: rs.map((r) => Math.round(r.backoffMs)),
      newConnections: rs.map((r) => r.newConnections),
      bytesUp: counts('bytesUp').map(Number),
      bytesDown: counts('bytesDown').map(Number),
      byOp: rs[0].byOp,
      errors: rs.map((r) => r.error).filter(Boolean),
      // W0 collector cross-check (null when the built tree has no src/store/metrics.ts).
      w0: rs.some((r) => r.w0) ? rs.map((r) => r.w0) : null,
      w0Agrees: rs.some((r) => r.w0) ? rs.every((r) => r.w0 && r.w0.physical === r.physicalRequests && r.w0.retries === r.physicalRetries && r.w0.throttled === r.throttled429) : null,
      results: rs.map((r) => r.result).filter((x) => x !== undefined),
    };
  });
}

const fmtList = (xs) => (xs.length && xs.every((x) => x === xs[0]) ? String(xs[0]) : xs.join('/'));

export function markdownTable(profile, rows) {
  const lines = [`#### ${profile}`, '', '| group | window | wall ms: median [min–max] (n) | per-op ms: median [min–max] (n) | logical | physical | retries | 429 | new conns | bytes up/down |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|'];
  for (const r of rows) {
    lines.push(`| ${r.group} | ${r.label} | ${r.wallMs.median} [${r.wallMs.min}–${r.wallMs.max}] (${r.wallMs.n}) | ${r.opMs.median ?? '–'} [${r.opMs.min ?? '–'}–${r.opMs.max ?? '–'}] (${r.opMs.n}) | ${fmtList(r.logicalOps)} | ${fmtList(r.physicalRequests)} | ${fmtList(r.physicalRetries)} | ${fmtList(r.throttled429)} | ${fmtList(r.newConnections)} | ${fmtList(r.bytesUp)}/${fmtList(r.bytesDown)} |`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------- main

async function main(args) {
  const deps = await engine();
  const runId = randomBytes(4).toString('hex');
  let target;
  if (args.target === 'local') {
    const config = { ...localStore(), bucket: `${LOCAL_BUCKET_PREFIX}${runId}` };
    target = { kind: 'local', config, prefix: newRunPrefix() };
  } else if (args.target === 'remote') {
    const remote = remoteConfigFromEnv();
    if (remote.refused) {
      console.error(`W7 remote run refused: ${remote.refused}`);
      console.error(`Variables (names only): ${Object.values(REMOTE_ENV).join(', ')}`);
      process.exitCode = 2;
      return;
    }
    if (args.profiles.some((p) => PROFILES[p]?.proxy)) {
      console.error('W7 remote run: only the "direct" profile applies (the proxy is plain HTTP).');
      process.exitCode = 2;
      return;
    }
    rememberSecrets(remote.config);
    target = { kind: 'remote', config: remote.config, label: remote.label, prefix: newRunPrefix() };
  } else throw new Error(`unknown --target ${args.target}`);

  const seqFor = Object.fromEntries(args.seqFor.split(',').filter(Boolean).map((kv) => kv.split('=')).map(([k, v]) => [k, Number(v)]));
  const output = {
    tool: 'tools/storage-bench/bench.mjs',
    startedAt: new Date().toISOString(),
    node: process.version,
    host: `${os.type()} ${os.release()} ${os.arch()}, ${os.cpus()[0]?.model} × ${os.cpus().length}`,
    target: describeTarget(target),
    options: { reps: args.reps, seq: args.seq, seqFor, concurrency: args.concurrency, idleMs: args.idleMs, skip: args.skip },
    profiles: {},
  };

  const s3 = deps.createS3Store(target.config);
  try {
    if (target.kind === 'local') {
      const made = await deps.ensureBucket(s3, { create: true });
      if (!made.created) throw new Error('local benchmark bucket unexpectedly existed');
    } else {
      await deps.ensureBucket(s3, { create: false });
      const existing = await listKeys(target.config, target.prefix);
      if (existing.keys.length) throw new Error('remote run prefix is not empty; refusing');
    }
    const port = Number(new URL(target.config.endpoint).port || 80);
    for (const name of args.profiles) {
      const profile = PROFILES[name];
      if (!profile) throw new Error(`unknown profile ${name}`);
      const profilePrefix = `${target.prefix}${name}/`;
      const coldKey = `${profilePrefix}shared/cold-ref.json`;
      await s3.putCreateOnly(coldKey, Buffer.alloc(215, 'r'), 'application/json');
      const proxy = profile.proxy ? await startStoreProxy({ targetPort: port, ...profile.proxy, seed: 7 }) : null;
      const reps = [];
      const proxyCounts = [];
      try {
        for (let rep = 0; rep < args.reps; rep++) {
          const before = proxy?.snapshot();
          const job = {
            kind: target.kind,
            bucket: target.config.bucket,
            endpoint: proxy ? proxy.origin : undefined,
            prefix: `${profilePrefix}rep-${rep}/`,
            coldKey,
            options: { seq: seqFor[name] ?? args.seq, concurrency: args.concurrency, idleMs: args.idleMs, skip: args.skip },
          };
          process.stderr.write(`[w7] ${name} rep ${rep + 1}/${args.reps}\n`);
          reps.push(await runWorker(job));
          if (proxy) {
            const after = proxy.snapshot();
            proxyCounts.push({ requests: after.requests - before.requests, connections: after.connections - before.connections, throttled: after.throttled - before.throttled });
          }
        }
      } finally {
        await proxy?.close();
      }
      const rows = aggregate(reps);
      const clientRequests = reps.map((r) => r.windows.reduce((n, w) => n + w.physicalRequests, 0));
      const clientConnections = reps.map((r) => r.windows.reduce((n, w) => n + w.newConnections, 0));
      output.profiles[name] = { note: profile.note, simulated: Boolean(profile.proxy?.rttMs || profile.proxy?.throttleSameKeyWrites), proxy: profile.proxy, rows, crossCheck: proxy ? { clientRequests, clientConnections, proxyRequests: proxyCounts.map((c) => c.requests), proxyConnections: proxyCounts.map((c) => c.connections), proxyThrottled: proxyCounts.map((c) => c.throttled) } : { clientRequests, clientConnections } };
      console.log(`\n${markdownTable(`${name} — ${profile.note}`, rows)}\n`);
    }
  } finally {
    const cleaned = await cleanupTarget(target).catch((e) => ({ error: redact(e.message) }));
    output.cleanup = cleaned;
    output.finishedAt = new Date().toISOString();
    console.error(`[w7] cleanup: ${JSON.stringify(cleaned)}`);
    if (args.out) await writeFile(args.out, `${JSON.stringify(output, null, 1)}\n`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  (args.worker ? workerMain() : main(args)).catch((error) => {
    console.error(`W7 benchmark failed: ${redact(error?.message ?? error)}`);
    process.exit(1);
  });
}
