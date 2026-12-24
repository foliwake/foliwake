// Go-live facts of the published history (chain.ts): the exact CAS time, the requester and the generation the
// publisher recorded for each committed live operation in the site's state database. Read-only, one indexed query
// per page; a missing or unreadable database leaves the times approximate.
import { existsSync } from 'node:fs';

/** Recorded operation facts by operation ID (from the publisher's state database). */
export interface OperationFacts {
  committedAt: string | null;
  requestedBy: string | null;
  generation: number | null;
}

export type OperationLookup = (
  operationIds: string[],
) => Promise<Map<string, OperationFacts>> | Map<string, OperationFacts>;

/** Read-only lookup in the publisher's state database (missing file or table: nothing known). */
export function stateDatabaseLookup(dbPath: string | null | undefined): OperationLookup {
  return async (ids) => {
    const out = new Map<string, OperationFacts>();
    if (!dbPath || ids.length === 0 || !existsSync(dbPath)) return out;
    const { DatabaseSync } = await import('node:sqlite');
    let db: InstanceType<typeof DatabaseSync> | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000;');
      if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'").get()) return out;
      const marks = ids.map(() => '?').join(',');
      const sql =
        `SELECT operation_id, intent FROM operations WHERE operation_id IN (${marks}) ` +
        "AND state IN ('committed', 'invalidation_pending', 'done')";
      const rows = db.prepare(sql).all(...ids);
      for (const row of rows as Array<{ operation_id: unknown; intent: unknown }>) {
        let intent: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(String(row.intent));
          intent = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
        } catch {
          intent = null;
        }
        if (!intent || intent.channel !== 'live') continue;
        const target =
          intent.target && typeof intent.target === 'object' ? (intent.target as Record<string, unknown>) : null;
        out.set(String(row.operation_id), {
          committedAt: typeof intent.committed_at === 'string' ? intent.committed_at : null,
          requestedBy:
            typeof intent.requested_by === 'string' && intent.requested_by !== '' ? intent.requested_by : null,
          generation: target && typeof target.generation === 'number' ? target.generation : null,
        });
      }
      return out;
    } catch {
      return out; // unreadable state database: times stay approximate (reported as such)
    } finally {
      db?.close();
    }
  };
}
