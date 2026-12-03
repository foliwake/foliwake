// Leases of the acquisition cache (cache.ts): the exclusive acquire lease and read leases of one binding.
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { cancelled, fail } from './errors.js';
import type { Lease } from './cache-schema.js';

/** A lease outlives its job deadline by this much before it counts as dead. */
export const LEASE_GRACE_MS = 60_000;
const ACQUIRE_POLL_MS = 100;
export const HOST_NAME = os.hostname();
/** Lease ids held by this process (a lease with our pid but not in this set is stale: pid reuse). */
export const HELD = new Set<string>();

/** What the cache's parts need of one open cache: its folder, its database, its clock and its transactions. */
export interface CacheCore {
  readonly dir: string;
  readonly db: DatabaseSync;
  now(): number;
  tx<T>(fn: () => T): T;
  /** Names the next temp object of this cache. */
  tempCounter: number;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v));

export function alive(c: CacheCore, row: { id: string; pid: number; host: string; expires_ms: number }): boolean {
  if (num(row.expires_ms) <= c.now()) return false;
  if (row.host !== HOST_NAME) return true; // another host: never taken over before its expiry
  if (num(row.pid) === process.pid) return HELD.has(row.id);
  return pidAlive(num(row.pid));
}

export function liveLeases(c: CacheCore): Array<{ id: string; kind: string; result_id: number | null }> {
  const rows = c.db.prepare('SELECT id, kind, result_id, pid, host, expires_ms FROM leases').all() as Array<{
    id: string;
    kind: string;
    result_id: number | null;
    pid: number;
    host: string;
    expires_ms: number;
  }>;
  return rows.filter((r) => alive(c, r));
}

/**
 * The exclusive acquire lease of this binding. Waits (bounded by the
 * deadline and the signal) while another live job holds it.
 */
export async function takeAcquireLease(c: CacheCore, deadline: number, signal: AbortSignal): Promise<Lease> {
  const id = `a_${randomBytes(9).toString('hex')}`;
  for (;;) {
    if (signal.aborted) throw cancelled();
    const taken = c.tx(() => {
      const holder = c.db
        .prepare("SELECT id, pid, host, expires_ms FROM leases WHERE kind = 'acquire'")
        .all() as Array<{ id: string; pid: number; host: string; expires_ms: number }>;
      for (const h of holder) {
        if (alive(c, h)) return false;
        c.db.prepare('DELETE FROM leases WHERE id = ?').run(h.id);
      }
      c.db
        .prepare("INSERT INTO leases (id, kind, result_id, pid, host, expires_ms) VALUES (?, 'acquire', NULL, ?, ?, ?)")
        .run(id, process.pid, HOST_NAME, deadline + LEASE_GRACE_MS);
      return true;
    });
    if (taken) {
      HELD.add(id);
      try {
        mkdirSync(path.join(c.dir, 'tmp', id), { recursive: true, mode: 0o700 });
      } catch {
        release(c, { id, kind: 'acquire' });
        throw fail('SOURCE_UNAVAILABLE', 'the acquisition cache could not create its temporary folder', {
          retryable: true,
        });
      }
      return { id, kind: 'acquire' };
    }
    if (c.now() + ACQUIRE_POLL_MS >= deadline)
      throw fail(
        'SOURCE_UNAVAILABLE',
        'another sync of this repository binding is still running; try again when it has finished',
        { retryable: true },
      );
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(cancelled());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ACQUIRE_POLL_MS);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** A read lease on a result (from pin() until the session ends). */
export function takeReadLease(c: CacheCore, resultId: number, deadline: number): Lease {
  const id = `r_${randomBytes(9).toString('hex')}`;
  c.tx(() =>
    c.db
      .prepare("INSERT INTO leases (id, kind, result_id, pid, host, expires_ms) VALUES (?, 'read', ?, ?, ?, ?)")
      .run(id, resultId, process.pid, HOST_NAME, deadline + LEASE_GRACE_MS),
  );
  HELD.add(id);
  return { id, kind: 'read' };
}

/** Releases a lease (idempotent); an acquire lease's temp folder is removed. */
export function release(c: CacheCore, lease: Lease): void {
  HELD.delete(lease.id);
  try {
    c.tx(() => c.db.prepare('DELETE FROM leases WHERE id = ?').run(lease.id));
  } catch {
    // the row expires on its own
  }
  if (lease.kind === 'acquire') rmSync(path.join(c.dir, 'tmp', lease.id), { recursive: true, force: true });
}
