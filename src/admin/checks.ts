// Explicit diagnostics of the admin API:
//
// - repository: the existing repository-binding verification (read-only Git).
// - storage-access: read-only — credentials present, bucket reachable (HEAD,
//   never created), site.json / local binding against this site.
// - storage-write: the existing capability probe (C1–C5) in a fresh prefix
//   `_probe/admin-<random>/`, then deletes exactly the keys the probe may have
//   written and reports `cleanup`. Never touches refs, releases or content;
//   never creates a bucket.
//
// Every check is bounded by a timeout and labelled with the configuration
// revision it tested; identical concurrent checks of one site share one run.
// Messages are redacted: no credential values, no provider response bodies.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';

import { describeBinding, readSiteBinding } from '../sites/binding.js';
import { type CredentialedSite, type Site, assertCredentials } from '../sites/config.js';
import { RepositoryError, verifyRepositoryBinding } from '../sites/repository.js';
import { checkStoreCapabilities, deleteProbeObject, ensureBucket, openStore, probeKeys as capabilityProbeKeys } from '../store/index.js';
import { invalidateStoreCapabilities } from '../store/capability-cache.js';
import { StoreError } from '../store/errors.js';
import { PROBE_PREFIX } from '../store/s3.js';

export interface CheckItem {
  name: string;
  ok: boolean;
  message: string;
}

export interface CheckResult {
  ok: boolean;
  checkedAt: string;
  revision: string | null;
  target?: string;
  message: string;
  items?: CheckItem[];
}

export interface StorageWriteResult extends CheckResult {
  prefix?: string;
  cleanup: 'complete' | 'incomplete' | 'not-needed';
  leftoverKeys?: string[];
}

export type CheckKind = 'repository' | 'storage-access' | 'storage-write' | 'cdn-cloudflare';

// One line for a failure, without stack or provider body.
export function describeFailure(error: unknown): string {
  if (error instanceof StoreError) return error.kind === 'missing_bucket' ? error.message : `${error.kind}: ${error.message}`;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code) && !error.message.includes(code) ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

function credentialItem(project: { file: string }, site: Site): { item: CheckItem; site: CredentialedSite | null } {
  if (site.missingCredentials.length) {
    return { item: { name: 'Credentials', ok: false, message: `Variable(s) ${site.missingCredentials.join(', ')} not set on the server; other keys are never used in their place.` }, site: null };
  }
  if (site.store === null) {
    return { item: { name: 'Storage', ok: false, message: 'This site names no storage (a local project entry).' }, site: null };
  }
  assertCredentials(project, site); // passes: missingCredentials is empty
  return { item: { name: 'Credentials', ok: true, message: 'The configured credential variables are set (values are never shown).' }, site };
}

function result(revision: string | null, target: string | null | undefined, items: CheckItem[], message: string): CheckResult {
  const out: CheckResult = { ok: items.every((i) => i.ok), checkedAt: new Date().toISOString(), revision, message, items };
  if (target !== undefined && target !== null) out.target = target;
  return out;
}

export async function checkRepository(site: Site, revision: string | null, { signal }: { signal?: AbortSignal } = {}): Promise<CheckResult> {
  const items: CheckItem[] = [];
  if (!existsSync(site.codeRoot)) {
    items.push({ name: 'Folder', ok: false, message: `${site.codeRoot} does not exist on this server.` });
    return result(revision, site.codeRoot, items, 'The code folder does not exist. Git was not changed.');
  }
  try {
    const identity = await verifyRepositoryBinding({ codeRoot: site.codeRoot, repository: site.repository, ...(signal ? { signal } : {}) });
    items.push({ name: 'Folder', ok: true, message: 'exists and is the root of a Git checkout' });
    items.push(
      identity.mode === 'local'
        ? { name: 'Remote identity', ok: true, message: 'local-only site: no remote is required' }
        : { name: 'Remote identity', ok: true, message: `origin matches ${identity.identity}` },
    );
    return result(revision, site.codeRoot, items, identity.mode === 'local' ? 'Local-only checkout verified. Git unchanged.' : `The checkout's origin matches ${identity.identity}. Git unchanged.`);
  } catch (error) {
    if (signal?.aborted) {
      items.push({ name: 'Timeout', ok: false, message: 'git did not answer in time; its process was stopped' });
      return result(revision, site.codeRoot, items, 'The check did not finish in time. Git unchanged.');
    }
    if (!(error instanceof RepositoryError)) throw error;
    items.push({ name: error.code === 'CODE_REPOSITORY_MISMATCH' || error.code === 'CODE_REPOSITORY_INVALID' ? 'Remote identity' : 'Folder', ok: false, message: `${error.code}: ${error.message}` });
    return result(revision, site.codeRoot, items, `${error.code}. Git unchanged.`);
  }
}

export async function checkStorageAccess(project: { file: string }, site: Site, revision: string | null, { signal }: { signal?: AbortSignal } = {}): Promise<CheckResult> {
  const items: CheckItem[] = [];
  const credentials = credentialItem(project, site);
  items.push(credentials.item);
  if (!credentials.site) return result(revision, site.storageTarget, items, 'Credentials are missing; the bucket was not contacted.');
  const store = signal ? abortableStore(credentials.site.store, signal) : openStore(credentials.site.store);
  try {
    await ensureBucket(store, { create: false }); // HEAD only; a missing bucket is an error, never created
    items.push({ name: 'Reachable', ok: true, message: 'HEAD bucket succeeded' });
  } catch (error) {
    items.push({ name: 'Reachable', ok: false, message: describeFailure(error) });
    return result(revision, site.storageTarget, items, 'The bucket could not be read. Nothing was written.');
  }
  try {
    const binding = await describeBinding({ store, site: credentials.site });
    items.push(
      binding.ok
        ? { name: 'Binding', ok: true, message: `site.json and the state directory name "${site.id}"` }
        : { name: 'Binding', ok: false, message: binding.problem ? `${binding.problem.code}: ${binding.problem.message}` : 'not bound' },
    );
  } catch (error) {
    items.push({ name: 'Binding', ok: false, message: describeFailure(error) });
  }
  const ok = items.every((i) => i.ok);
  return result(revision, site.storageTarget, items, ok ? `Bucket reachable and bound to ${site.id}. Publishing permissions have not been tested.` : 'Read-only check found problems. Nothing was written.');
}

/** Keys checkStoreCapabilities() may write under its prefix (single source: src/store/capabilities.ts). */
export const probeKeys = (prefix: string): string[] => capabilityProbeKeys(prefix).all;

/** Upper bound of the cleanup after the probe. */
export const CLEANUP_TIMEOUT_MS = 5_000;

/**
 * An S3 store whose every request is aborted when `signal` fires (owner
 * decision E: a timed-out check must not keep running). Requests already
 * aborted fail at once, so a probe stops within one step after the deadline.
 */
export function abortableStore(config: CredentialedSite['store'], signal: AbortSignal, timeoutMs?: number) {
  return openStore({ // a local folder (file:) has no requests to abort
    ...config,
    ...(timeoutMs === undefined ? {} : { timeoutMs: Math.min(timeoutMs, config.timeoutMs ?? timeoutMs) }),
    throttleRetries: 0,
    fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      return fetch(request, { signal: AbortSignal.any([request.signal, signal]) });
    },
  });
}

// Deletes the probe's keys (and only those) and verifies with a GET that each
// is gone; returns the keys not proven gone. Bounded by CLEANUP_TIMEOUT_MS.
async function cleanupProbe(config: CredentialedSite['store'], prefix: string): Promise<string[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('cleanup deadline', 'TimeoutError')), CLEANUP_TIMEOUT_MS);
  const store = abortableStore(config, controller.signal, CLEANUP_TIMEOUT_MS);
  const leftovers: string[] = [];
  try {
    for (const key of probeKeys(prefix)) {
      try {
        await deleteProbeObject(store, key);
        if ((await store.get(key)).status !== 'missing') leftovers.push(key);
      } catch {
        leftovers.push(key);
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return leftovers;
}

export async function checkStorageWrite(project: { file: string }, site: Site, revision: string | null, { timeoutMs }: { timeoutMs: number }): Promise<StorageWriteResult> {
  const items: CheckItem[] = [];
  const credentials = credentialItem(project, site);
  items.push(credentials.item);
  const notRun = (message: string): StorageWriteResult => ({ ...result(revision, site.storageTarget, items, message), ok: false, cleanup: 'not-needed' });
  if (!credentials.site) return notRun('Credentials are missing; nothing was written.');
  const config = credentials.site.store;
  // One deadline for the whole check before the cleanup; every request of the
  // probe is aborted when it passes.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException(`timed out after ${timeoutMs} ms`, 'TimeoutError')), timeoutMs);
  const store = abortableStore(config, deadline.signal, timeoutMs);
  const prefix = `${PROBE_PREFIX}admin-${randomBytes(8).toString('hex')}/`;
  let report: { ok: boolean; failures: string[] };
  try {
    try {
      await ensureBucket(store, { create: false });
      items.push({ name: 'Reachable', ok: true, message: 'HEAD bucket succeeded' });
      const binding = await readSiteBinding(store);
      if (binding && binding.site !== site.id) {
        items.push({ name: 'Binding', ok: false, message: `This bucket is bound to site "${binding.site}"; the probe does not write into another site's bucket.` });
        return notRun('The bucket belongs to another site; nothing was written.');
      }
    } catch (error) {
      items.push({ name: 'Reachable', ok: false, message: deadline.signal.aborted ? `timed out after ${timeoutMs} ms` : describeFailure(error) });
      return notRun('The bucket could not be read; nothing was written.');
    }
    report = await checkStoreCapabilities(store, { prefix }).catch((error: unknown) => ({ ok: false, failures: [describeFailure(error)], prefix }));
  } finally {
    clearTimeout(timer);
  }
  const timedOut = deadline.signal.aborted;
  // An explicit check that did not pass: the operations of this process must probe again before relying on a cached success (W1).
  if (timedOut || !report.ok) invalidateStoreCapabilities(openStore(config));
  // The probe has stopped (its requests were aborted); clean up with a fresh, bounded budget.
  const leftovers = await cleanupProbe(config, prefix);
  items.push(
    timedOut
      ? { name: 'Capabilities', ok: false, message: `timed out after ${timeoutMs} ms; in-flight requests were aborted and the probe stopped` }
      : report.ok
        ? { name: 'Capabilities', ok: true, message: 'Immutable creation and conditional updates are supported (C1–C5).' }
        : { name: 'Capabilities', ok: false, message: report.failures.join('; ') },
  );
  items.push(
    leftovers.length
      ? { name: 'Cleanup', ok: false, message: `${leftovers.length} probe object(s) under ${prefix} could not be confirmed deleted within ${CLEANUP_TIMEOUT_MS} ms: ${leftovers.join(', ')}` }
      : { name: 'Cleanup', ok: true, message: `every probe object under ${prefix} was deleted` },
  );
  const message = timedOut
    ? `The probe did not finish within ${timeoutMs} ms and was stopped. Only probe objects were written.`
    : report.ok
      ? 'Immutable creation and conditional updates are supported (C1–C5). Only probe objects were written.'
      : 'The store does not support safe publication. Only probe objects were written.';
  const out: StorageWriteResult = {
    ...result(revision, site.storageTarget, items, message),
    ok: !timedOut && report.ok && leftovers.length === 0,
    prefix,
    cleanup: leftovers.length ? 'incomplete' : 'complete',
  };
  if (leftovers.length) out.leftoverKeys = leftovers;
  return out;
}

/** Bounds a read-only check with a timeout (its work is reads only, so abandoning it is safe). */
export async function withTimeout<T extends CheckResult>(work: Promise<T>, timeoutMs: number, revision: string | null, target: string | null | undefined): Promise<T | CheckResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<CheckResult>((resolve) => {
    timer = setTimeout(() => resolve(result(revision, target, [{ name: 'Timeout', ok: false, message: `no answer within ${timeoutMs} ms` }], `The check did not finish within ${timeoutMs} ms.`)), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Shares one run between identical concurrent checks (§3 "coalesced"). */
export class Coalescer {
  readonly #running = new Map<string, Promise<unknown>>();

  run<T>(key: string, start: () => Promise<T>): Promise<T> {
    const existing = this.#running.get(key);
    if (existing) return existing as Promise<T>;
    const promise = start().finally(() => this.#running.delete(key));
    this.#running.set(key, promise);
    return promise;
  }
}
