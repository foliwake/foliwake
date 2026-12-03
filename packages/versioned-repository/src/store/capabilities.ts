// Fast probe of the conditional-write capabilities C1–C5 (releases contract §9).
// Publication must refuse to run when this returns ok:false. Probe objects are
// written under `_probe/<random>/`; the engine's publisher probe deletes exactly them afterwards,
// best effort (src/store/open.ts cleanupProbeObjects), and the admin write check deletes and verifies its own.
import { randomBytes } from 'node:crypto';

import { StoreError } from './errors.js';
import type { GetResult, Store } from './types.js';

export interface CapabilityReport {
  ok: boolean;
  failures: string[];
  prefix: string;
}

// Message of a rejected probe request (original: reason?.message).
function reasonOf(result: PromiseRejectedResult | undefined): string | undefined {
  const reason: unknown = result?.reason;
  return reason instanceof Error ? reason.message : reason === undefined || reason === null ? undefined : (reason as { message?: string }).message;
}

function bytes(label: string): Buffer {
  return Buffer.from(`${label}:${randomBytes(12).toString('hex')}`, 'utf8');
}

/**
 * Every key checkStoreCapabilities() may write under its prefix — the single
 * source for callers that clean up after a probe (admin write check).
 */
export function probeKeys(prefix: string): { pointer: string; concurrent: string; absent: string; all: string[] } {
  const keys = { pointer: `${prefix}pointer.json`, concurrent: `${prefix}concurrent-create`, absent: `${prefix}absent.json` };
  return { ...keys, all: [keys.pointer, keys.concurrent, keys.absent] };
}

export async function checkStoreCapabilities(store: Store, { concurrency = 5, prefix }: { concurrency?: number; prefix?: string } = {}): Promise<CapabilityReport> {
  const base = prefix ?? `_probe/${randomBytes(8).toString('hex')}/`;
  const failures: string[] = [];
  const fail = (message: string): void => {
    failures.push(message);
  };

  // Runs one probe step; a thrown StoreError is a failure, not a crash.
  async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      const kind = error instanceof StoreError ? error.kind : error instanceof Error ? error.name : 'Error';
      fail(`${name}: ${kind}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function expectBody(name: string, key: string, expected: Buffer, token?: string): Promise<GetResult | undefined> {
    const got = await store.get(key);
    if (got.status !== 'ok') {
      fail(`${name}: GET ${key} returned ${got.status} after a successful write`);
      return undefined;
    }
    if (!got.body.equals(expected)) fail(`${name}: GET ${key} returned different bytes`);
    if (token !== undefined && got.token !== token) {
      fail(`${name}: GET ${key} token ${got.token} differs from write token ${token}`);
    }
    return got;
  }

  // C1 create-only (+ C4: a store that ignores If-None-Match fails here) and C5.
  const keys = probeKeys(base);
  const pointer = keys.pointer;
  const v1 = bytes('v1');
  let token1: string | undefined;
  await step('C1 create-only', async () => {
    const first = await store.putCreateOnly(pointer, v1, 'application/json');
    if (first.status !== 'created') {
      fail(`C1: first create-only PUT returned ${first.status}`);
      return;
    }
    token1 = first.token;
    const second = await store.putCreateOnly(pointer, bytes('v1-overwrite'), 'application/json');
    if (second.status !== 'exists') fail(`C1/C4: create-only PUT on an existing key returned ${second.status} (If-None-Match ignored?)`);
    await expectBody('C1/C5', pointer, v1, token1);
  });

  // C1 concurrent create-only.
  await step('C1 concurrent create-only', async () => {
    const key = keys.concurrent;
    const results = await Promise.allSettled(
      Array.from({ length: concurrency }, (_, i) => store.putCreateOnly(key, bytes(`c${i}`))),
    );
    const created = results.filter((r) => r.status === 'fulfilled' && r.value.status === 'created').length;
    const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (created !== 1) fail(`C1: ${concurrency} concurrent create-only PUTs produced ${created} creations`);
    if (errors.length) fail(`C1: ${errors.length} concurrent create-only PUTs threw: ${reasonOf(errors[0])}`);
  });

  // C2 pointer CAS (+ C4: a store that ignores If-Match fails the stale case) and C5.
  if (token1 !== undefined) {
    const firstToken = token1;
    await step('C2 CAS', async () => {
      const v2 = bytes('v2');
      const good = await store.putIfMatch(pointer, v2, firstToken, 'application/json');
      if (good.status !== 'ok') {
        fail(`C2: CAS with the current token returned ${good.status}`);
        return;
      }
      if (good.token === firstToken) fail('C2: CAS returned the same token for different bytes');
      await expectBody('C2/C5', pointer, v2, good.token);
      const stale = await store.putIfMatch(pointer, bytes('v3-stale'), firstToken, 'application/json');
      if (stale.status !== 'precondition_failed') {
        fail(`C2/C4: CAS with a stale token returned ${stale.status} (If-Match ignored?)`);
      }
      const current = await expectBody('C2', pointer, v2, good.token);

      // Concurrent CAS with the same token: exactly one may win.
      if (current?.status === 'ok') {
        const results = await Promise.allSettled(
          Array.from({ length: concurrency }, (_, i) =>
            store.putIfMatch(pointer, bytes(`race${i}`), current.token, 'application/json'),
          ),
        );
        const won = results.filter((r) => r.status === 'fulfilled' && r.value.status === 'ok').length;
        const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (won !== 1) fail(`C2: ${concurrency} concurrent CAS PUTs with one token produced ${won} successes`);
        if (errors.length) fail(`C2: ${errors.length} concurrent CAS PUTs threw: ${reasonOf(errors[0])}`);
      }
    });
  } else {
    fail('C2: skipped because C1 did not produce a token');
  }

  // C3 If-Match on an absent key never creates it.
  await step('C3 missing pointer', async () => {
    const key = keys.absent;
    const result = await store.putIfMatch(key, bytes('absent'), token1 ?? '"probe-token"', 'application/json');
    if (result.status !== 'missing' && result.status !== 'precondition_failed') {
      fail(`C3: If-Match PUT on an absent key returned ${result.status}`);
    }
    const after = await store.get(key);
    if (after.status !== 'missing') fail('C3: If-Match PUT on an absent key created it');
  });

  return { ok: failures.length === 0, failures, prefix: base };
}
