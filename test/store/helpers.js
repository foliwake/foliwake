// Shared helpers for the store conformance tests (releases contract §9).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import net from 'node:net';

import { AwsClient } from 'aws4fetch';

import { createS3Store, ensureBucket } from '../../dist/store/index.js';

/** The local store of docker-compose.yml (test values only); FOLIWAKE_S3_* point elsewhere. */
export function localStoreConfig(env = process.env) {
  return {
    endpoint: env.FOLIWAKE_S3_ENDPOINT ?? 'http://127.0.0.1:8333',
    bucket: env.FOLIWAKE_S3_BUCKET ?? 'foliwake',
    region: env.FOLIWAKE_S3_REGION ?? 'us-east-1',
    accessKeyId: env.FOLIWAKE_S3_ACCESS_KEY ?? 'foliwake-local-access',
    secretAccessKey: env.FOLIWAKE_S3_SECRET_KEY ?? 'foliwake-local-secret-not-for-production',
    timeoutMs: Number(env.FOLIWAKE_S3_TIMEOUT_MS ?? 10000),
  };
}

export const TEST_BUCKET_PREFIX = 'foliwake-test-';
export const N = 25; // concurrency for C1/C2 races (contract asks N >= 20)

export function baseStoreConfig() {
  return localStoreConfig();
}

export function randomBucketName() {
  return `${TEST_BUCKET_PREFIX}${randomBytes(6).toString('hex')}`;
}

export function rand(label = 'x') {
  return Buffer.from(`${label}:${randomBytes(8).toString('hex')}`);
}

// Decides whether S3 tests run. Unreachable → tests FAIL (via `before`) with
// `unreachable` as the message; FOLIWAKE_SKIP_STORE=1 → tests skip with a reason.
export async function s3Environment() {
  const config = baseStoreConfig();
  if (process.env.FOLIWAKE_SKIP_STORE === '1') {
    return { config, skip: 'FOLIWAKE_SKIP_STORE=1: SeaweedFS conformance tests skipped', unreachable: null };
  }
  try {
    await fetch(config.endpoint, { signal: AbortSignal.timeout(3000) });
    return { config, skip: false, unreachable: null };
  } catch (error) {
    return {
      config,
      skip: false,
      unreachable:
        `SeaweedFS S3 endpoint ${config.endpoint} is unreachable (${error?.cause?.code ?? error?.cause?.errors?.[0]?.code ?? error?.cause?.message ?? error?.name}). ` +
        'Start it with `docker compose up -d`, or set FOLIWAKE_SKIP_STORE=1 to skip the store conformance tests.',
    };
  }
}

// Fresh test bucket per suite; returns {bucket, config, makeStore(overrides), cleanup()}.
export async function createTestBucket(env) {
  if (env.unreachable) throw new Error(env.unreachable);
  const bucket = randomBucketName();
  const config = { ...env.config, bucket };
  const makeStore = (overrides = {}) => createS3Store({ ...config, ...overrides });
  const result = await ensureBucket(makeStore());
  assert.equal(result.created, true, `test bucket ${bucket} should be new`);
  return { bucket, config, makeStore, cleanup: () => deleteTestBucket(config) };
}

function unescapeXml(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

// Deletes every object in a `foliwake-test-*` bucket, then the bucket. Refuses any other name.
export async function deleteTestBucket({ endpoint, bucket, region, accessKeyId, secretAccessKey }) {
  if (!bucket.startsWith(TEST_BUCKET_PREFIX)) throw new Error(`refusing to delete non-test bucket ${bucket}`);
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region, retries: 0 });
  const base = `${endpoint.replace(/\/+$/, '')}/${encodeURIComponent(bucket)}`;
  let continuation = null;
  for (let page = 0; page < 1000; page += 1) {
    const url = new URL(base);
    url.searchParams.set('list-type', '2');
    if (continuation) url.searchParams.set('continuation-token', continuation);
    const res = await fetch(await client.sign(url.toString(), { method: 'GET' }));
    const xml = await res.text();
    if (res.status === 404) return;
    assert.equal(res.status, 200, `list ${bucket}: ${xml.slice(0, 200)}`);
    const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => unescapeXml(m[1]));
    for (const key of keys) {
      const target = `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
      const del = await fetch(await client.sign(target, { method: 'DELETE' }));
      await del.arrayBuffer();
    }
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);
    if (/<IsTruncated>true<\/IsTruncated>/.test(xml) && next) continuation = unescapeXml(next[1]);
    else break;
  }
  const res = await fetch(await client.sign(base, { method: 'DELETE' }));
  await res.arrayBuffer();
}

// --- fault-injecting fetch wrappers ----------------------------------------

function resetError() {
  const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  return Object.assign(new TypeError('fetch failed'), { cause });
}

function refusedError() {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8333'), { code: 'ECONNREFUSED' });
  return Object.assign(new TypeError('fetch failed'), { cause });
}

// Wraps fetch so that the next `times` matching requests are sent for real and
// applied, but the response is lost (connection reset after the store applied it).
export function lostResponseFetch({ match = () => true, times = 1 } = {}) {
  const state = { remaining: times, applied: [] };
  const wrapped = async (request) => {
    if (state.remaining > 0 && match(request)) {
      state.remaining -= 1;
      const response = await fetch(request);
      await response.arrayBuffer();
      state.applied.push(response.status);
      throw resetError();
    }
    return fetch(request);
  };
  return Object.assign(wrapped, { state });
}

// Applies the request for real, then hangs until the adapter's timeout aborts it.
export function hangAfterApplyFetch({ match = () => true } = {}) {
  const state = { applied: [] };
  const wrapped = async (request) => {
    if (!match(request)) return fetch(request);
    const response = await fetch(request);
    await response.arrayBuffer();
    state.applied.push(response.status);
    return new Promise((_, reject) => {
      if (request.signal.aborted) reject(request.signal.reason);
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
  };
  return Object.assign(wrapped, { state });
}

// Fails before anything is sent (connection refused).
export function refusedFetch({ match = () => true } = {}) {
  const state = { calls: 0 };
  const wrapped = async (request) => {
    if (match(request)) {
      state.calls += 1;
      throw refusedError();
    }
    return fetch(request);
  };
  return Object.assign(wrapped, { state });
}

// Applies the request for real (optionally), then answers with a fixed status.
export function statusFetch(status, { apply = false, match = () => true, code = 'InternalError' } = {}) {
  const state = { applied: [] };
  const wrapped = async (request) => {
    if (!match(request)) return fetch(request);
    if (apply) {
      const response = await fetch(request);
      await response.arrayBuffer();
      state.applied.push(response.status);
    }
    return new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });
  };
  return Object.assign(wrapped, { state });
}

export const isPut = (request) => request.method === 'PUT';

// A fake S3 server (in memory) that ignores every conditional header: every PUT
// succeeds and overwrites. Used for C4 through the real adapter.
export function headerIgnoringS3Fetch() {
  const objects = new Map();
  let counter = 0;
  return async (request) => {
    const key = new URL(request.url).pathname;
    if (request.method === 'PUT') {
      const body = Buffer.from(await request.arrayBuffer());
      const etag = `"fake-${++counter}"`;
      objects.set(key, { body, etag, type: request.headers.get('content-type') });
      return new Response(null, { status: 200, headers: { etag } });
    }
    if (request.method === 'GET') {
      const object = objects.get(key);
      if (!object) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      return new Response(object.body, { status: 200, headers: { etag: object.etag, 'content-type': object.type ?? '' } });
    }
    return new Response(null, { status: 200 });
  };
}

// A store object that ignores conditions (unconditional writes) — the C4 stub.
export function createHeaderIgnoringStore() {
  const objects = new Map();
  let counter = 0;
  const write = (key, bytes, contentType) => {
    const token = `"ignore-${++counter}"`;
    objects.set(key, { body: Buffer.from(bytes), token, contentType });
    return token;
  };
  return {
    kind: 'stub',
    async get(key) {
      const o = objects.get(key);
      return o ? { status: 'ok', body: Buffer.from(o.body), token: o.token, contentType: o.contentType } : { status: 'missing' };
    },
    async putCreateOnly(key, bytes, contentType) {
      return { status: 'created', token: write(key, bytes, contentType) };
    },
    async putIfMatch(key, bytes, _token, contentType) {
      return { status: 'ok', token: write(key, bytes, contentType) };
    },
  };
}

// A port with nothing listening on it (for a real connection-refused test).
export async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function countStatuses(results) {
  const counts = {};
  for (const r of results) {
    const label = r.status === 'fulfilled' ? r.value.status : `throw:${r.reason?.kind ?? r.reason?.name}`;
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}
