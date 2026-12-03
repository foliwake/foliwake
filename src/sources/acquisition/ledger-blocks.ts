// Blocks of the host ledger (ledger.ts): per (family, principal) or host-wide, never shortened.
import type { Block, LedgerCore, Throttle } from './ledger-schema.js';

const blockKey = (family: string, principal: string): string => `${family}\0${principal}`;

/** The block in force for (family, principal), host-wide blocks included; null when none. */
export function blocked(c: LedgerCore, family: string, principal: string): (Block & { retryAfterMs: number }) | null {
  const now = c.now();
  let best: Block | null = null;
  for (const p of [principal, '*']) {
    const memory = c.blocks.get(blockKey(family, p));
    if (memory && memory.until > now && (!best || memory.until > best.until)) best = memory;
  }
  const stored = c.shared(
    (db) =>
      db
        .prepare(
          'SELECT principal, until_ms, reason FROM blocks WHERE family = ? AND principal IN (?, ?) AND until_ms > ?',
        )
        .all(family, principal, '*', now) as Array<{ principal: string; until_ms: number; reason: string }>,
    [],
  );
  for (const row of stored) {
    // Whatever is learned from the shared file is mirrored (its own scope, the longest deadline):
    // a later fallback to in-process accounting never forgets a server deadline already seen.
    const learned = remember(c, family, row.principal, { until: Number(row.until_ms), reason: row.reason });
    if (!best || learned.until > best.until) best = learned;
  }
  return best ? { ...best, retryAfterMs: best.until - now } : null;
}

// Keeps the LONGER of the known and the learned block in memory (never shortened); returns it.
export function remember(c: LedgerCore, family: string, principal: string, block: Block): Block {
  const key = blockKey(family, principal);
  const known = c.blocks.get(key);
  const kept = known && known.until >= block.until ? known : block;
  c.blocks.set(key, kept);
  return kept;
}

/** Records a block; an existing longer block is never shortened. */
export function block(c: LedgerCore, family: string, principal: string, waitMs: number, reason: string): Throttle {
  const now = c.now();
  const until = now + Math.max(0, Math.ceil(waitMs));
  const merged = remember(c, family, principal, { until, reason });
  const final = c.shared(
    (db) =>
      c.tx(db, () => {
        const row = db
          .prepare('SELECT until_ms FROM blocks WHERE family = ? AND principal = ?')
          .get(family, principal) as { until_ms: number } | undefined;
        const value = Math.max(merged.until, row ? Number(row.until_ms) : 0);
        db.prepare(
          'INSERT INTO blocks (family, principal, until_ms, reason) VALUES (?, ?, ?, ?) ON CONFLICT (family, principal) DO UPDATE SET until_ms = excluded.until_ms, reason = excluded.reason',
        ).run(family, principal, value, value === merged.until ? merged.reason : reason);
        return value;
      }),
    merged.until,
  );
  // The final shared maximum (possibly a longer deadline another process recorded) is mirrored too.
  if (final > merged.until) remember(c, family, principal, { until: final, reason });
  return { until: final, retryAfterMs: Math.max(0, final - now), scope: principal === '*' ? 'host' : 'principal' };
}
