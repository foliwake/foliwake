// W7 storage benchmark tool (tools/storage-bench): statistics without invented percentiles,
// the latency/throttling proxy, physical-vs-logical request accounting through the engine's
// own S3 adapter, remote-target refusals and redaction, cleanup guards, and one small
// end-to-end run against the local SeaweedFS.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { createS3Store } from '../../dist/store/index.js';
import { aggregate, redact } from '../../tools/storage-bench/bench.mjs';
import { createMeter, distribution, runLimited, summarizeWindow } from '../../tools/storage-bench/instrument.mjs';
import { seededRandom, startStoreProxy } from '../../tools/storage-bench/proxy.mjs';
import { REMOTE_ENV, cleanupTarget, describeTarget, remoteConfigFromEnv } from '../../tools/storage-bench/target.mjs';
import { s3Environment } from '../store/helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dirs = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

test('distribution reports every sample, median and range, and never a percentile', () => {
  const d = distribution([5, 1, 3, 2]);
  assert.deepEqual(d, { n: 4, median: 2.5, min: 1, max: 5, samples: [5, 1, 3, 2] });
  assert.equal(distribution([3, 1, 2]).median, 2);
  assert.equal(distribution([]).n, 0);
  assert.ok(!Object.keys(d).some((k) => /^p\d/.test(k)));
});

test('runLimited never exceeds its concurrency and keeps input order', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await runLimited([...Array(20).keys()], 4, async (i) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight -= 1;
    return i * 2;
  });
  assert.equal(peak, 4);
  assert.deepEqual(out, [...Array(20).keys()].map((i) => i * 2));
});

test('seeded jitter is repeatable', () => {
  const a = seededRandom(7);
  const b = seededRandom(7);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
});

// A tiny fake upstream: answers every request 200 after `holdMs` (so PUTs overlap).
async function fakeUpstream(holdMs = 0) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => setTimeout(() => res.writeHead(200, { etag: '"t"' }).end('ok'), holdMs));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

test('proxy injects the configured round trip and handshake cost', async () => {
  const up = await fakeUpstream();
  const proxy = await startStoreProxy({ targetPort: up.port, rttMs: 60, handshakeRtts: 2 });
  try {
    const t0 = performance.now();
    await (await fetch(`${proxy.origin}/b/k`)).text();
    const cold = performance.now() - t0;
    // A request issued in the same tick as the previous body completes can race undici's
    // socket release and open a second socket (observed with Node 22.22.2); wait a moment.
    await new Promise((r) => setTimeout(r, 5));
    const t1 = performance.now();
    await (await fetch(`${proxy.origin}/b/k`)).text();
    const warm = performance.now() - t1;
    assert.ok(cold >= 175, `cold ${cold}`); // 1 RTT + 2 handshake RTTs
    assert.ok(warm >= 58 && warm < 150, `warm ${warm}`);
    assert.equal(proxy.counters.connections, 1);
  } finally {
    await proxy.close();
    await up.close();
  }
});

test('proxy closeConnections forces a new connection per request', async () => {
  const up = await fakeUpstream();
  const proxy = await startStoreProxy({ targetPort: up.port, closeConnections: true });
  try {
    for (let i = 0; i < 4; i++) await (await fetch(`${proxy.origin}/b/k`)).text();
    assert.equal(proxy.counters.requests, 4);
    assert.equal(proxy.counters.connections, 4);
  } finally {
    await proxy.close();
    await up.close();
  }
});

test('proxy throttles only overlapping PUTs to the same key', async () => {
  const up = await fakeUpstream(40);
  const proxy = await startStoreProxy({ targetPort: up.port, throttleSameKeyWrites: true });
  try {
    const same = await Promise.all([0, 1, 2].map(() => fetch(`${proxy.origin}/b/same`, { method: 'PUT', body: 'x' }).then((r) => r.status)));
    assert.deepEqual(same.sort(), [200, 429, 429]);
    const distinct = await Promise.all([0, 1, 2].map((i) => fetch(`${proxy.origin}/b/k${i}`, { method: 'PUT', body: 'x' }).then((r) => r.status)));
    assert.deepEqual(distinct, [200, 200, 200]);
    assert.equal(proxy.counters.throttled, 2);
  } finally {
    await proxy.close();
    await up.close();
  }
});

test('meter separates logical operations from physical attempts of the real S3 adapter (429 retries)', async () => {
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return calls <= 2 ? new Response('<Error><Code>SlowDown</Code></Error>', { status: 429 }) : new Response('{}', { status: 200, headers: { etag: '"e1"' } });
  };
  const meter = createMeter({ fetchImpl: fake });
  try {
    const store = meter.wrapStore(createS3Store({ endpoint: 'http://127.0.0.1:1', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's', fetch: meter.fetch, throttleDelayMs: 5 }));
    const w = meter.open('t');
    const result = await store.putCreateOnly('k', Buffer.from('abc'));
    meter.close();
    assert.equal(result.status, 'created');
    const s = summarizeWindow(w);
    assert.equal(s.logicalOps, 1);
    assert.equal(s.physicalRequests, 3);
    assert.equal(s.physicalRetries, 2);
    assert.equal(s.throttled429, 2);
    assert.equal(s.bytesUp, 9);
    assert.ok(s.backoffMs >= 10, `backoff ${s.backoffMs}`);
    assert.deepEqual(s.byOp, { 'put-create-only': 3 });
  } finally {
    meter.dispose();
  }
});

test('remote target is refused without authorisation, with incomplete config, or a non-isolated bucket; reasons carry no values', () => {
  const secret = 'SUPERSECRETVALUE';
  const full = {
    [REMOTE_ENV.authorised]: 'yes',
    [REMOTE_ENV.endpoint]: 'https://acct123.example.invalid',
    [REMOTE_ENV.bucket]: 'foliwake-bench-iso',
    [REMOTE_ENV.accessKeyId]: 'AKIDVALUE',
    [REMOTE_ENV.secretAccessKey]: secret,
  };
  const cases = [
    { ...full, [REMOTE_ENV.authorised]: undefined },
    { ...full, [REMOTE_ENV.secretAccessKey]: '' },
    { ...full, [REMOTE_ENV.bucket]: 'foliwake-live' },
    { ...full, [REMOTE_ENV.endpoint]: 'http://acct123.example.invalid' },
  ];
  for (const env of cases) {
    const r = remoteConfigFromEnv(env);
    assert.ok(r.refused, JSON.stringify(Object.keys(env)));
    for (const v of [secret, 'AKIDVALUE', 'acct123', 'foliwake-live']) assert.ok(!r.refused.includes(v), r.refused);
  }
  assert.match(remoteConfigFromEnv({}).refused, /pending owner authorisation/);
  const ok = remoteConfigFromEnv(full);
  assert.equal(ok.config.region, 'auto');
  const described = JSON.stringify(describeTarget({ kind: 'remote', label: 'r2', config: ok.config }));
  for (const v of [secret, 'AKIDVALUE', 'acct123', 'foliwake-bench-iso']) assert.ok(!described.includes(v));
  assert.equal(redact('GET https://acct123.example.invalid/foliwake-bench-iso/x', ['https://acct123.example.invalid', 'foliwake-bench-iso']), 'GET (redacted)/(redacted)/x');
});

test('cleanup refuses buckets and prefixes that do not belong to the benchmark', async () => {
  const config = { endpoint: 'http://127.0.0.1:1', bucket: 'foliwake', region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 's' };
  await assert.rejects(cleanupTarget({ kind: 'local', config }), /non-benchmark bucket/);
  for (const prefix of ['', 'foliwake-bench/', 'refs/', 'foliwake-bench/../refs/']) {
    await assert.rejects(cleanupTarget({ kind: 'remote', config: { ...config, bucket: 'x-bench' }, prefix }), /refusing to clean/);
  }
});

test('aggregate keeps one wall-time sample per repetition and never emits p95', () => {
  const window = (wallMs) => ({ group: 'steady', label: 'w', wallMs, logicalOps: 2, physicalRequests: 2, physicalRetries: 0, throttled429: 0, backoffMs: 0, newConnections: 0, bytesUp: 0, bytesDown: 10, byOp: { get: 2 }, opMs: [1, 2], attemptMs: [1, 2], error: null });
  const rows = aggregate([{ windows: [window(10)] }, { windows: [window(12)] }, { windows: [window(11)] }]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].wallMs, { n: 3, median: 11, min: 10, max: 12, samples: [10, 12, 11] });
  assert.ok(!JSON.stringify(rows).includes('p95'));
});

// ---- end to end against the local SeaweedFS (same convention as the store conformance tests).
let env;
before(async () => {
  env = await s3Environment();
});

test('a small run against local SeaweedFS completes, reconciles client and proxy counts, and deletes its bucket', async (t) => {
  if (env.skip) return t.skip(env.skip);
  if (env.unreachable) throw new Error(env.unreachable);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-w7-'));
  dirs.push(dir);
  const out = path.join(dir, 'r.json');
  const run = spawnSync(process.execPath, ['tools/storage-bench/bench.mjs', '--profiles', 'proxy-0', '--reps', '1', '--seq', '2', '--concurrency', '1,4', '--idle-ms', '10', '--skip', 'probe-capabilities,opening-current,same-key', '--out', out], { cwd: REPO, encoding: 'utf8', timeout: 120000 });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(result.cleanup.bucketDeleted, true);
  const profile = result.profiles['proxy-0'];
  assert.deepEqual(profile.crossCheck.clientRequests, profile.crossCheck.proxyRequests);
  assert.deepEqual(profile.crossCheck.clientConnections, profile.crossCheck.proxyConnections);
  const labels = profile.rows.map((r) => r.label);
  for (const l of ['cold-first-get-ref', 'setup-seed-fixtures', 'compat-checks', 'chain-2x5-sequential', 'media-verify-get-c4', 'idle-reconnect-get-ref']) assert.ok(labels.includes(l), l);
  const compat = profile.rows.find((r) => r.label === 'compat-checks').results[0];
  assert.ok(Object.values(compat).every(Boolean), JSON.stringify(compat));
  assert.equal(profile.rows.find((r) => r.label === 'cold-first-get-ref').newConnections[0], 1);
  assert.ok(!JSON.stringify(result).includes(env.config.secretAccessKey));
});
