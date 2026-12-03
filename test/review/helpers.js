// Helpers of the regression tests in this directory. Reproductions only: nothing
// here changes application code. S3 helpers refuse any bucket whose name does not
// start with `foliwake-test-review-` (shared SeaweedFS on 127.0.0.1:8333).
import '../isolate-ledger.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { AwsClient } from 'aws4fetch';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CLI = path.join(REPO, 'src/cli/foliwake.js');
export const ENDPOINT = 'http://127.0.0.1:8333';
export const REVIEW_PREFIX = 'foliwake-test-review-';
// Same local test credentials as docker-compose.yml / config/seaweedfs/s3.json.
const CREDENTIALS = { accessKeyId: 'foliwake-local-access', secretAccessKey: 'foliwake-local-secret-not-for-production' };

export const reviewBucket = (tag) => `${REVIEW_PREFIX}${tag}-${randomBytes(4).toString('hex')}`;

function client() {
  return new AwsClient({ ...CREDENTIALS, service: 's3', region: 'us-east-1', retries: 0 });
}

function guard(bucket) {
  if (!bucket.startsWith(REVIEW_PREFIX)) throw new Error(`review helpers only touch ${REVIEW_PREFIX}* buckets, not ${bucket}`);
}

/** True when the local SeaweedFS answers at all (any HTTP status). */
export async function storeReachable() {
  try {
    await fetch(ENDPOINT, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

export async function bucketExists(bucket) {
  guard(bucket);
  const res = await fetch(await client().sign(`${ENDPOINT}/${bucket}`, { method: 'HEAD' }));
  return res.status === 200;
}

export async function getObject(bucket, key) {
  guard(bucket);
  const res = await fetch(await client().sign(`${ENDPOINT}/${bucket}/${key}`, { method: 'GET', headers: { 'Accept-Encoding': 'identity' } }));
  if (res.status !== 200) return null;
  return Buffer.from(await res.arrayBuffer());
}

/** Deletes every object and then the bucket itself (review buckets only). */
export async function dropBucket(bucket) {
  guard(bucket);
  const c = client();
  if (!(await bucketExists(bucket))) return;
  for (let page = 0; page < 100; page += 1) {
    const list = await fetch(await c.sign(`${ENDPOINT}/${bucket}?list-type=2&max-keys=1000`, { method: 'GET' }));
    const xml = await list.text();
    const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
    if (keys.length === 0) break;
    for (const key of keys) {
      await fetch(await c.sign(`${ENDPOINT}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' }));
    }
  }
  await fetch(await c.sign(`${ENDPOINT}/${bucket}`, { method: 'DELETE' }));
}

/** Runs the real CLI; never throws on a non-zero exit. */
export async function cli(args, { cwd = REPO, env = {} } = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FOLIWAKE_')));
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], { cwd, env: { ...clean, ...env }, timeout: 120000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

/** Raw GET with an explicit Host header (fetch cannot set Host). */
export function rawGet(port, pathname, host, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { Host: host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

export function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
