// Concurrency slots of the host ledger (ledger.ts): per family, shared across processes through hosts.db.
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

import { cancelled, deadlinePassed } from './errors.js';
import type { LedgerCore } from './ledger-schema.js';

const SLOT_POLL_MS = 50;

/** The default cancellable wait of a ledger. */
export const realSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(cancelled());
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    signal.addEventListener('abort', onAbort, { once: true });
  });

const HOST_NAME = os.hostname();

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function liveSlots(c: LedgerCore, db: DatabaseSync, family: string, now: number): number {
  const rows = db.prepare('SELECT id, pid, host, expires_ms FROM slots WHERE family = ?').all(family) as Array<{
    id: string;
    pid: number;
    host: string;
    expires_ms: number;
  }>;
  let live = 0;
  for (const r of rows) {
    // A slot of a dead holder on this host, or past its expiry, is reclaimed.
    const dead =
      Number(r.expires_ms) <= now ||
      (r.host === HOST_NAME && Number(r.pid) !== process.pid && !pidAlive(Number(r.pid)));
    if (dead) db.prepare('DELETE FROM slots WHERE id = ?').run(r.id);
    else live += 1;
  }
  return live;
}

// One attempt to take a slot; true when taken.
export function trySlot(c: LedgerCore, family: string, limit: number, id: string, expires: number): boolean {
  if (!Number.isFinite(limit)) return true;
  const local = c.inflight.get(family) ?? 0;
  if (local >= limit) return false;
  const ok = c.shared(
    (db) =>
      c.tx(db, () => {
        const now = c.now();
        if (liveSlots(c, db, family, now) >= limit) return false;
        db.prepare('INSERT INTO slots (id, family, pid, host, expires_ms) VALUES (?, ?, ?, ?, ?)').run(
          id,
          family,
          process.pid,
          HOST_NAME,
          expires,
        );
        return true;
      }),
    true,
  );
  if (ok) c.inflight.set(family, local + 1);
  return ok;
}

export function releaseSlot(c: LedgerCore, family: string, limit: number, id: string): void {
  if (!Number.isFinite(limit)) return;
  c.inflight.set(family, Math.max(0, (c.inflight.get(family) ?? 1) - 1));
  c.shared((db) => {
    db.prepare('DELETE FROM slots WHERE id = ?').run(id);
    return null;
  }, null);
  for (const wake of [...c.waiters]) wake();
}

export async function waitSlot(
  c: LedgerCore,
  family: string,
  concurrency: number,
  id: string,
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  for (;;) {
    if (signal.aborted) throw cancelled();
    const now = c.now();
    if (now >= deadline) throw deadlinePassed();
    if (trySlot(c, family, concurrency, id, deadline + 60_000)) return;
    await new Promise<void>((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        c.waiters.delete(done);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        done();
        reject(cancelled());
      };
      const timer = setTimeout(done, Math.min(SLOT_POLL_MS, Math.max(1, deadline - now)));
      c.waiters.add(done);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
