// Process-level reuse of successful store capability probes (speed work package W1;
// releases contract §9, probe policy amended 2026-10-24).
//
// Before W1 every preview/publication ran checkStoreCapabilities() (19 requests,
// including concurrent conditional writes to one key). A long-lived process
// (admin server, integration service, `serve`) now reuses a SUCCESSFUL probe of
// the exact same effective store configuration for a bounded time:
//
// - Key: the store's configuration identity — endpoint, bucket, region, access
//   key ID, secret, request timeout, throttling settings and the identity of an
//   injected fetch — hashed with a random per-process salt (storeIdentity()).
//   A different credential or configuration never inherits another's result;
//   the identity is never logged or reported. Stores without an identity
//   (memory/prefixed/custom stores) are probed every time, as before.
// - Lifetime: FOLIWAKE_CAPABILITY_CACHE_TTL_MS (default 10 min — proposed, pending review; at most 1 h;
//   0 disables reuse). After it, the next caller probes again. Nothing is
//   persisted: a new process (every CLI invocation) probes on first use.
// - Single flight: concurrent first users share one probe. A failed or
//   rejected probe is never cached: every waiter gets that failure and the next
//   caller probes again. A probe that was invalidated while running is not
//   stored either: its pending entry is the claim, and only the caller holding
//   the claim still in the map may store a result.
//   Invalidating an identity with nothing cached or running keeps no state, so
//   repeated failures of never-cached configurations (an admin read with
//   rejected credentials builds a fresh fetch identity per call) stay bounded.
// - Invalidation (invalidateStoreCapabilities(), called by the S3 adapter):
//   any answer that shows the store or its configuration is not what the probe
//   saw — 501 (not implemented), a missing ETag, 400/401/403/405 rejections,
//   NoSuchBucket, and create-only "exists" for an object that cannot be read.
//   NOT invalidating: ordinary outcomes (412 precondition failed, 404 missing
//   key), integrity errors of one object, throttling (429, retried) and
//   transient/ambiguous failures (timeouts, resets, 5xx): those say nothing
//   about conditional-write semantics, and every publication still makes its
//   real conditional writes and resolves ambiguous outcomes (contract §6.6), so
//   they must not turn into perpetual re-probes. An explicit check (the
//   dashboard's storage-write check) always probes, and its failure
//   invalidates the cached success of that configuration.
// - Bounded: at most MAX_ENTRIES configurations (least recently used evicted).
// - Deploy sessions (./capability-session.ts): inside withCapabilitySession() a success of a
//   configuration is granted to the rest of that session (hard lifetime, revoked by invalidation),
//   whatever this cache's TTL; `force` still probes.
import { createHash, randomBytes } from 'node:crypto';

import { count } from '../instrumentation.js';
import { type CapabilityReport, checkStoreCapabilities } from './capabilities.js';
import { grantInSession, revokeInSessions, sessionGrant } from './capability-session.js';
import type { Store } from './types.js';

export const DEFAULT_CAPABILITY_TTL_MS = 10 * 60 * 1000;
export const MAX_CAPABILITY_TTL_MS = 60 * 60 * 1000;
export const MAX_ENTRIES = 64;

const IDENTITY = Symbol('store.config-identity');
// Generated on first use: some runtimes (Cloudflare Workers) refuse random bytes while a module loads.
let salt: Buffer | undefined;
const SALT = (): Buffer => (salt ??= randomBytes(32));

/** Configuration fields that decide how a store behaves (S3StoreOptions minus nothing that matters). */
export interface StoreConfigFields {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  timeoutMs: number;
  throttleRetries: number;
  throttleDelayMs: number;
  /** null: the global fetch; otherwise a per-process ID of the injected function. */
  fetchId: number | null;
}

const fetchIds = new WeakMap<object, number>();
let nextFetchId = 1;
/** A per-process ID of an injected fetch (tests, abortable wrappers): different functions never share. */
export function fetchIdentity(fn: unknown): number | null {
  if (fn === undefined || fn === globalThis.fetch) return null;
  if (typeof fn !== 'function') return -1;
  let id = fetchIds.get(fn);
  if (id === undefined) {
    id = nextFetchId++;
    fetchIds.set(fn, id);
  }
  return id;
}

/** The salted identity of an exact store configuration (never logged or reported). */
export function configIdentity(fields: StoreConfigFields): string {
  const material = JSON.stringify([fields.endpoint.replace(/\/+$/, ''), fields.bucket, fields.region, fields.accessKeyId, fields.secretAccessKey, fields.timeoutMs, fields.throttleRetries, fields.throttleDelayMs, fields.fetchId]);
  return createHash('sha256').update(SALT()).update(material).digest('hex');
}

/** Attaches the configuration identity to a store (S3 adapter). */
export function setStoreIdentity(store: Store, identity: string): void {
  Object.defineProperty(store, IDENTITY, { enumerable: false, value: identity });
}

export function storeIdentity(store: Store | null | undefined): string | null {
  if (!store) return null;
  const value: unknown = Reflect.get(store, IDENTITY);
  return typeof value === 'string' ? value : null;
}

type Entry = { state: 'pending'; promise: Promise<CapabilityReport> } | { state: 'ok'; report: CapabilityReport; verifiedAt: number; expiresAt: number };

const entries = new Map<string, Entry>(); // the only per-identity state (bounded by MAX_ENTRIES)
const stats = { probes: 0, hits: 0, joined: 0, invalidations: 0, evictions: 0 };

export function capabilityTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FOLIWAKE_CAPABILITY_CACHE_TTL_MS;
  if (raw === undefined || raw === '') return DEFAULT_CAPABILITY_TTL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_CAPABILITY_TTL_MS;
  return Math.min(n, MAX_CAPABILITY_TTL_MS);
}

export interface EnsureOptions {
  now?: () => number;
  ttlMs?: number;
  /** Probe even when a valid success is cached (explicit recheck); the new result replaces it. */
  force?: boolean;
  /** The probe (tests). */
  probe?: (store: Store) => Promise<CapabilityReport>;
}

export interface EnsuredCapabilities extends CapabilityReport {
  /** True when a cached success of this exact configuration was reused (no request sent). */
  cached: boolean;
}

// Invalidations so far (any configuration). A session grant is given only by a probe during which
// none happened: an invalidation while a probe ran must not be undone by its late success.
let invalidationGeneration = 0;

// A failed or rejected probe of `key`: its session grants, its cached success and the claim of a
// probe still running are dropped, and the generation moves on, so no probe that started before
// (another session's, still pending) can grant or cache it afterwards.
function revokeGrants(key: string): void {
  invalidationGeneration += 1;
  revokeInSessions(key);
  entries.delete(key);
}

// The session's grant after a probe of `key` that started at `generation`: a success is granted only
// when no invalidation or failure happened meanwhile; a failure revokes the configuration's grants.
function settleGrant(key: string, report: CapabilityReport, generation: number): void {
  if (!report.ok) revokeGrants(key);
  else if (generation === invalidationGeneration) grantInSession(key, report);
}

// Runs `probe`; a rejection revokes the grants of `key` (when there is one) before it propagates.
async function probeRevokingOnRejection(key: string | null, probe: () => Promise<CapabilityReport>): Promise<CapabilityReport> {
  try {
    return await probe();
  } catch (error) {
    if (key !== null) revokeGrants(key); // a probe that could not run proves nothing: no grant stands on an older one
    throw error;
  }
}

function remember(key: string, entry: Entry): void {
  entries.delete(key);
  entries.set(key, entry);
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value as string; // size > 0
    entries.delete(oldest);
    stats.evictions += 1;
  }
}

/**
 * The capability report for `store`: a cached success of the same exact
 * configuration while it is valid, otherwise a real probe (shared by
 * concurrent callers). Failures are returned, never cached.
 */
export async function ensureStoreCapabilities(store: Store, { now = Date.now, ttlMs = capabilityTtlMs(), force = false, probe = (s) => checkStoreCapabilities(s) }: EnsureOptions = {}): Promise<EnsuredCapabilities> {
  const key = storeIdentity(store);
  const granted = key !== null && !force ? sessionGrant(key) : null;
  if (granted) {
    stats.hits += 1;
    count('store.capabilities.session');
    return { ...granted, failures: [...granted.failures], cached: true };
  }
  const generation = invalidationGeneration;
  if (key === null || ttlMs <= 0) {
    stats.probes += 1;
    count('store.capabilities.probed');
    const report = await probeRevokingOnRejection(key, () => probe(store));
    if (key !== null) settleGrant(key, report, generation);
    return { ...report, cached: false };
  }
  const entry = entries.get(key);
  if (entry?.state === 'ok' && !force) {
    if (now() < entry.expiresAt) {
      remember(key, entry); // most recently used
      stats.hits += 1;
      count('store.capabilities.cached');
      return { ...entry.report, failures: [...entry.report.failures], cached: true };
    }
    entries.delete(key); // expired: revalidate below
  }
  if (entry?.state === 'pending') {
    stats.joined += 1;
    count('store.capabilities.joined');
    const report = await probeRevokingOnRejection(key, () => entry.promise);
    settleGrant(key, report, generation);
    return { ...report, cached: false };
  }
  stats.probes += 1;
  count('store.capabilities.probed');
  const promise = probe(store);
  const pending: Entry = { state: 'pending', promise };
  remember(key, pending);
  let report: CapabilityReport;
  try {
    report = await probeRevokingOnRejection(key, () => promise);
  } catch (error) {
    if (entries.get(key) === pending) entries.delete(key);
    throw error;
  }
  settleGrant(key, report, generation);
  // An invalidation, a failed probe (revokeGrants) or an eviction while the probe ran: not stored.
  if (entries.get(key) === pending) {
    if (report.ok && generation === invalidationGeneration) {
      const at = now();
      remember(key, { state: 'ok', report: { ...report, failures: [] }, verifiedAt: at, expiresAt: at + ttlMs });
    } else {
      entries.delete(key);
    }
  }
  return { ...report, cached: false };
}

/** Called with the identity of every invalidation (s3-checksum.ts forgets its decision there). */
const invalidationListeners = new Set<(identity: string) => void>();

/** Runs `listener` on every invalidation of a store identity, whatever caused it. */
export function onStoreCapabilitiesInvalidated(listener: (identity: string) => void): void {
  invalidationListeners.add(listener);
}

/** Drops the cached result (and the claim of a running probe) of a store or identity; the next caller probes. Nothing cached or running: a no-op. */
export function invalidateStoreCapabilities(target: Store | string | null | undefined): void {
  const key = typeof target === 'string' ? target : storeIdentity(target ?? null);
  if (key === null) return;
  for (const listener of invalidationListeners) listener(key);
  invalidationGeneration += 1;
  revokeInSessions(key);
  if (entries.delete(key)) {
    stats.invalidations += 1;
    count('store.capabilities.invalidated');
  }
}

/** Forgets every cached result and resets the counters (tests, benchmarks' cold runs). */
export function clearCapabilityCache(): void {
  entries.clear();
  for (const key of Object.keys(stats) as Array<keyof typeof stats>) stats[key] = 0;
}

/** Counters of this process (tests and diagnostics; no identities). */
export function capabilityCacheStats(): { entries: number; probes: number; hits: number; joined: number; invalidations: number; evictions: number } {
  return { entries: entries.size, ...stats };
}
