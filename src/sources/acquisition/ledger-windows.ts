// Rate windows and token buckets of the host ledger (ledger.ts).
import type { BucketSpec, LedgerCore } from './ledger-schema.js';

export function recordWindow(
  c: LedgerCore,
  family: string,
  principal: string,
  w: { resource: string; limit: number; remaining: number; resetMs: number | null },
  now: number,
): void {
  mirrorWindow(c, family, principal, w.resource, {
    limit: w.limit,
    remaining: w.remaining,
    resetMs: w.resetMs,
    observed: now,
  });
  c.shared((db) => {
    db.prepare(
      'INSERT INTO windows (family, principal, resource, lim, remaining, reset_ms, observed_ms) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (family, principal, resource) DO UPDATE SET lim = excluded.lim, remaining = excluded.remaining, reset_ms = excluded.reset_ms, observed_ms = excluded.observed_ms',
    ).run(family, principal, w.resource, w.limit, w.remaining, w.resetMs, now);
    return null;
  }, null);
}

// The newer observation of a window wins in memory (mirrors what is read from the shared file too).
export function mirrorWindow(
  c: LedgerCore,
  family: string,
  principal: string,
  resource: string,
  w: { limit: number; remaining: number; resetMs: number | null; observed: number },
): void {
  const key = `${family}\0${principal}\0${resource}`;
  const known = c.windows.get(key);
  if (!known || w.observed >= known.observed) c.windows.set(key, w);
}

/**
 * The smallest known remaining request budget of (family, principal) whose
 * window has not reset yet, or null when unknown.
 */
export function remaining(
  c: LedgerCore,
  family: string,
  principal: string,
): { limit: number; remaining: number; resetMs: number | null } | null {
  const now = c.now();
  let best: { limit: number; remaining: number; resetMs: number | null } | null = null;
  const consider = (w: { limit: number; remaining: number; resetMs: number | null }): void => {
    if (w.resetMs !== null && w.resetMs <= now) return;
    if (!best || w.remaining < best.remaining) best = w;
  };
  const rows = c.shared(
    (db) =>
      db
        .prepare(
          'SELECT resource, lim, remaining, reset_ms, observed_ms FROM windows WHERE family = ? AND principal = ?',
        )
        .all(family, principal) as Array<{
        resource: string;
        lim: number;
        remaining: number;
        reset_ms: number | null;
        observed_ms: number;
      }>,
    [],
  );
  for (const r of rows)
    mirrorWindow(c, family, principal, r.resource, {
      limit: Number(r.lim),
      remaining: Number(r.remaining),
      resetMs: r.reset_ms === null ? null : Number(r.reset_ms),
      observed: Number(r.observed_ms),
    });
  for (const [key, w] of c.windows)
    if (key.startsWith(`${family}\0${principal}\0`))
      consider({ limit: w.limit, remaining: w.remaining, resetMs: w.resetMs });
  return best;
}

// Refill, then take one token when `take` and one is available. Returns the tokens left and the wait for the next one.
export function takeToken(
  c: LedgerCore,
  family: string,
  bucket: BucketSpec,
  take: boolean,
): { ok: boolean; tokens: number; waitMs: number } {
  const now = c.now();
  const rate = bucket.perMinute / 60_000;
  const step = (state: {
    tokens: number;
    refreshed: number;
  }): { ok: boolean; tokens: number; waitMs: number; next: { tokens: number; refreshed: number } } => {
    const tokens = Math.min(bucket.capacity, state.tokens + Math.max(0, now - state.refreshed) * rate);
    if (take && tokens >= 1)
      return { ok: true, tokens: tokens - 1, waitMs: 0, next: { tokens: tokens - 1, refreshed: now } };
    return {
      ok: !take,
      tokens,
      waitMs: tokens >= 1 ? 0 : Math.ceil((1 - tokens) / rate),
      next: { tokens, refreshed: now },
    };
  };
  const key = `${family}\0${bucket.name}`;
  const memory = c.buckets.get(key) ?? { tokens: bucket.capacity, refreshed: now };
  const shared = c.shared(
    (db) =>
      c.tx(db, () => {
        const row = db
          .prepare('SELECT tokens, refreshed_ms FROM buckets WHERE family = ? AND bucket = ?')
          .get(family, bucket.name) as { tokens: number; refreshed_ms: number } | undefined;
        // Never more tokens than the in-process view (a fallback must not refill a bucket).
        const base = row
          ? {
              tokens: Math.min(Number(row.tokens), memory.tokens + Math.max(0, now - memory.refreshed) * rate),
              refreshed: Number(row.refreshed_ms),
            }
          : memory;
        const r = step(base);
        if (take)
          db.prepare(
            'INSERT INTO buckets (family, bucket, tokens, refreshed_ms) VALUES (?, ?, ?, ?) ON CONFLICT (family, bucket) DO UPDATE SET tokens = excluded.tokens, refreshed_ms = excluded.refreshed_ms',
          ).run(family, bucket.name, r.next.tokens, r.next.refreshed);
        return r;
      }),
    null,
  );
  const r = shared ?? step(memory);
  // Mirrored also on a read: tokens other processes took stay taken after a fallback.
  c.buckets.set(key, r.next);
  return r;
}

// Gives back a bucket token that was taken for a request that never went out.
export function refundToken(c: LedgerCore, family: string, bucket: BucketSpec): void {
  const key = `${family}\0${bucket.name}`;
  const memory = c.buckets.get(key);
  if (memory) memory.tokens = Math.min(bucket.capacity, memory.tokens + 1);
  c.shared((db) => {
    db.prepare('UPDATE buckets SET tokens = MIN(?, tokens + 1) WHERE family = ? AND bucket = ?').run(
      bucket.capacity,
      family,
      bucket.name,
    );
    return null;
  }, null);
}
