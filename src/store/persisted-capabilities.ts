// A successful store capability probe kept in the site's state directory (F4, preview speed), so a new
// process (every CLI command: `preview <page> --sync`) does not probe again within the lifetime of the
// in-process cache (FOLIWAKE_CAPABILITY_CACHE_TTL_MS, default 10 min, at most 1 h; 0: never reused).
// Releases contract §9.3 ("Cold process").
//
// - Key: an HMAC of the store configuration (endpoint, bucket, region, access key ID, secret) and the
//   engine build, with a random key of the state directory (`cache/.capability-key`, 0600): no
//   credential is written, another configuration or engine build never inherits the result.
// - One record per state directory (`cache/store-capabilities.json`): a site has one store.
// - Consulted at most once per process and configuration: after that the in-process cache decides, so a
//   long-lived server keeps its invalidations (a 403 or 501 answer makes its next operation probe).
// - Only a success of a real probe is written; a failed probe removes the record.
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { count } from '../observability/timings.js';
import { engineIdentity } from '../shared/engine-identity.js';
import { type EnsuredCapabilities, capabilityTtlMs, storeIdentity } from './capability-cache.js';
import { ensureStoreCapabilities, isLocalStore } from './open.js';
import type { Store } from './types.js';

/** The configuration fields a probe result depends on (S3StoreOptions). */
export interface ProbedConfig {
  endpoint: string;
  bucket: string;
  region?: string | undefined;
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
}

interface PersistedProbe {
  key: string;
  verifiedAt: number;
}

export interface PersistedOptions {
  stateDir: string;
  config: ProbedConfig;
  now?: () => number;
  ttlMs?: number;
}

const consulted = new Set<string>(); // keys whose record this process has already used or refreshed

/** ensureStoreCapabilities, answered by a recent success recorded in the state directory when there is one. */
export async function ensurePersistedCapabilities(store: Store, options: PersistedOptions): Promise<EnsuredCapabilities> {
  const { stateDir, config, now = Date.now, ttlMs = capabilityTtlMs() } = options;
  const { build } = engineIdentity();
  if (isLocalStore(store) || storeIdentity(store) === null || ttlMs <= 0 || build === null) {
    return ensureStoreCapabilities(store);
  }
  const key = await recordKey(stateDir, config, build);
  if (!consulted.has(key)) {
    consulted.add(key);
    const record = await readRecord(stateDir);
    if (record?.key === key && now() - record.verifiedAt < ttlMs && now() >= record.verifiedAt) {
      count('store.capabilities.persisted');
      return { ok: true, failures: [], prefix: '', cached: true };
    }
  }
  const report = await ensureStoreCapabilities(store).catch(async (error: unknown) => {
    await rm(recordPath(stateDir), { force: true }); // a probe that could not run proves nothing
    throw error;
  });
  if (!report.ok) await rm(recordPath(stateDir), { force: true });
  else if (!report.cached) await writeRecord(stateDir, { key, verifiedAt: now() });
  return report;
}

const recordPath = (stateDir: string): string => path.join(stateDir, 'cache', 'store-capabilities.json');

async function readRecord(stateDir: string): Promise<PersistedProbe | null> {
  try {
    const record = JSON.parse(await readFile(recordPath(stateDir), 'utf8')) as Partial<PersistedProbe>;
    if (typeof record.key !== 'string' || typeof record.verifiedAt !== 'number') return null;
    return { key: record.key, verifiedAt: record.verifiedAt };
  } catch {
    return null; // missing or damaged: probed
  }
}

async function writeRecord(stateDir: string, record: PersistedProbe): Promise<void> {
  const file = recordPath(stateDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`; // no random draw (golden sequences fix the generator)
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined); // only costs a probe next time
  }
}

// The HMAC of the configuration and the engine build with the state directory's own random key.
async function recordKey(stateDir: string, config: ProbedConfig, build: string): Promise<string> {
  const endpoint = config.endpoint.replace(/\/+$/, '');
  const fields = [endpoint, config.bucket, config.region ?? '', config.accessKeyId ?? '', config.secretAccessKey ?? ''];
  return createHmac('sha256', await stateKey(stateDir)).update(JSON.stringify([build, ...fields])).digest('hex');
}

async function stateKey(stateDir: string): Promise<Buffer> {
  const file = path.join(stateDir, 'cache', '.capability-key');
  const key = await readFile(file).catch(() => null);
  if (key !== null && key.byteLength === 32) return key;
  await mkdir(path.dirname(file), { recursive: true });
  const fresh = randomBytes(32);
  try {
    await writeFile(file, fresh, { flag: 'wx', mode: 0o600 });
    return fresh;
  } catch {
    return readFile(file); // another process created it first
  }
}

/** Tests: forget which records this process has used. */
export function resetPersistedCapabilities(): void {
  consulted.clear();
}
