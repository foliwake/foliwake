// Benchmark targets for the W7 storage benchmark, and their cleanup.
//
//  - local:  the local SeaweedFS (default http://127.0.0.1:8333, local test credentials from
//            docker-compose defaults / FOLIWAKE_S3_* overrides). A fresh `foliwake-test-w7-*`
//            bucket per run, deleted afterwards.
//  - remote: an OPERATOR-SUPPLIED, ISOLATED bucket on R2 or a second provider. Configured only
//            through the environment variables named in REMOTE_ENV (values are never printed,
//            logged or written to results). Refused unless FOLIWAKE_BENCH_REMOTE_AUTHORISED=yes,
//            the bucket name contains "bench" or "test", and the run prefix under it is empty.
//            The bucket is never created or deleted; only the run's own prefix is cleaned.
import { randomBytes } from 'node:crypto';

import { AwsClient } from 'aws4fetch';

/** Environment variable NAMES for a remote run. Nothing in the repository sets them. */
export const REMOTE_ENV = Object.freeze({
  authorised: 'FOLIWAKE_BENCH_REMOTE_AUTHORISED',
  label: 'FOLIWAKE_BENCH_REMOTE_LABEL',
  endpoint: 'FOLIWAKE_BENCH_REMOTE_ENDPOINT',
  bucket: 'FOLIWAKE_BENCH_REMOTE_BUCKET',
  region: 'FOLIWAKE_BENCH_REMOTE_REGION',
  accessKeyId: 'FOLIWAKE_BENCH_REMOTE_ACCESS_KEY_ID',
  secretAccessKey: 'FOLIWAKE_BENCH_REMOTE_SECRET_ACCESS_KEY',
});

export const LOCAL_BUCKET_PREFIX = 'foliwake-test-w7-';
export const RUN_PREFIX_ROOT = 'foliwake-bench/';

export function newRunPrefix(date = new Date()) {
  return `${RUN_PREFIX_ROOT}${date.toISOString().slice(0, 10)}-${randomBytes(6).toString('hex')}/`;
}

/** Remote store config from the environment, or {refused: reason}. Never includes values in reasons. */
export function remoteConfigFromEnv(env = process.env) {
  if (env[REMOTE_ENV.authorised] !== 'yes') {
    return { refused: `remote run not authorised: set ${REMOTE_ENV.authorised}=yes only after the owner authorises it (pending owner authorisation)` };
  }
  const missing = ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey'].filter((k) => !env[REMOTE_ENV[k]]).map((k) => REMOTE_ENV[k]);
  if (missing.length) return { refused: `remote configuration incomplete; missing: ${missing.join(', ')}` };
  const bucket = env[REMOTE_ENV.bucket];
  if (!/(bench|test)/i.test(bucket)) {
    return { refused: `remote bucket name must contain "bench" or "test" (an isolated, disposable bucket); refusing ${REMOTE_ENV.bucket}` };
  }
  let endpoint;
  try {
    endpoint = new URL(env[REMOTE_ENV.endpoint]);
  } catch {
    return { refused: `${REMOTE_ENV.endpoint} is not a URL` };
  }
  if (endpoint.protocol !== 'https:') return { refused: `${REMOTE_ENV.endpoint} must be https` };
  return {
    config: {
      endpoint: endpoint.toString().replace(/\/+$/, ''),
      bucket,
      region: env[REMOTE_ENV.region] || 'auto',
      accessKeyId: env[REMOTE_ENV.accessKeyId],
      secretAccessKey: env[REMOTE_ENV.secretAccessKey],
      timeoutMs: 20000,
    },
    label: env[REMOTE_ENV.label] || 'remote',
  };
}

/** A description of a target that is safe to print and store (no endpoint host, no keys). */
export function describeTarget(target) {
  if (target.kind === 'local') return { kind: 'local', store: 'SeaweedFS (local)', endpoint: target.config.endpoint, bucket: target.config.bucket };
  return { kind: 'remote', store: target.label, endpoint: '(redacted)', bucket: '(redacted)' };
}

function signer(config) {
  return new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: 's3', region: config.region, retries: 0 });
}

const unescapeXml = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Lists keys under `prefix` (ListObjectsV2). */
export async function listKeys(config, prefix, { fetchImpl = globalThis.fetch, max = 100000 } = {}) {
  const client = signer(config);
  const base = `${config.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(config.bucket)}`;
  const keys = [];
  let continuation = null;
  for (let page = 0; page < 1000 && keys.length < max; page += 1) {
    const url = new URL(base);
    url.searchParams.set('list-type', '2');
    if (prefix) url.searchParams.set('prefix', prefix);
    if (continuation) url.searchParams.set('continuation-token', continuation);
    const res = await fetchImpl(await client.sign(url.toString(), { method: 'GET' }));
    const xml = await res.text();
    if (res.status === 404) return { keys, bucketMissing: true };
    if (res.status !== 200) throw new Error(`list failed: HTTP ${res.status}`);
    for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(unescapeXml(m[1]));
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);
    if (/<IsTruncated>true<\/IsTruncated>/.test(xml) && next) continuation = unescapeXml(next[1]);
    else break;
  }
  return { keys, bucketMissing: false };
}

/**
 * Deletes every key under `prefix` (which must start with RUN_PREFIX_ROOT, or be '' for a local
 * foliwake-test-w7-* bucket), and for local targets the bucket itself. Returns {deleted}.
 */
export async function cleanupTarget(target, { fetchImpl = globalThis.fetch } = {}) {
  const { config } = target;
  const local = target.kind === 'local';
  if (local && !config.bucket.startsWith(LOCAL_BUCKET_PREFIX)) throw new Error(`refusing to delete non-benchmark bucket ${config.bucket}`);
  const prefix = local ? '' : target.prefix;
  if (!local && (typeof prefix !== 'string' || !prefix.startsWith(RUN_PREFIX_ROOT) || prefix.includes('..') || prefix === RUN_PREFIX_ROOT)) {
    throw new Error('refusing to clean outside a foliwake-bench/<run>/ prefix');
  }
  const client = signer(config);
  const base = `${config.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(config.bucket)}`;
  let deleted = 0;
  for (let round = 0; round < 20; round += 1) {
    const { keys, bucketMissing } = await listKeys(config, prefix, { fetchImpl });
    if (bucketMissing) return { deleted, bucketDeleted: local };
    if (keys.length === 0) break;
    for (const key of keys) {
      if (!local && !key.startsWith(prefix)) throw new Error('listing returned a key outside the run prefix');
      const res = await fetchImpl(await client.sign(`${base}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' }));
      await res.arrayBuffer();
      deleted += 1;
    }
  }
  if (!local) return { deleted, bucketDeleted: false };
  const res = await fetchImpl(await client.sign(base, { method: 'DELETE' }));
  await res.arrayBuffer();
  return { deleted, bucketDeleted: res.status === 204 || res.status === 200 || res.status === 404 };
}
