// What of a site's state database the rule needs, checked before it is read. A table that is absent as a whole is
// absent history: a database from before it, or a site that never used it. A table or column that is missing although
// others need it is missing evidence: nothing can be proven then, and the site is left alone.
import type { DatabaseSync } from 'node:sqlite';

import type { Blocker, OperationTableName } from './rule.js';

const REQUIRED_COLUMNS = {
  core_operations: [
    'id',
    'kind',
    'site',
    'state',
    'finished_at',
    'delivery',
    'result',
    'steps',
    'warnings',
    'error',
    'input',
  ],
  core_operation_links: ['operation_id', 'kind', 'ref'],
  operations: ['operation_id', 'kind', 'state', 'updated_at', 'intent'],
  invalidations: ['operation_id', 'state'],
  branch_operations: ['operation_id', 'kind', 'state', 'updated_at', 'intent'],
} as const satisfies Record<OperationTableName | 'core_operation_links' | 'invalidations', readonly string[]>;

type NeededTable = keyof typeof REQUIRED_COLUMNS;

export interface StateTables {
  /** Whether the table is there with every column that the rule reads. */
  isUsable(table: NeededTable): boolean;
  hasColumn(table: string, column: string): boolean;
  /** One per table that is there without a column it needs. */
  blockers: Blocker[];
}

const COLUMNS = `
  SELECT tables.name AS name, columns.name AS column_name
  FROM sqlite_master AS tables JOIN pragma_table_info(tables.name) AS columns
  WHERE tables.type = 'table'`;

function columnsByTable(db: DatabaseSync): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const row of db.prepare(COLUMNS).iterate()) {
    const name = String(row.name);
    const columns = found.get(name) ?? new Set<string>();
    found.set(name, columns.add(String(row.column_name)));
  }
  return found;
}

export const missingEvidence = (detail: string): Blocker => ({ reason: 'missing-evidence', operation: null, detail });

export function readStateTables(db: DatabaseSync): StateTables {
  const found = columnsByTable(db);
  const hasColumn = (table: string, column: string): boolean => found.get(table)?.has(column) ?? false;
  const missingIn = (table: NeededTable): string[] =>
    REQUIRED_COLUMNS[table].filter((column) => !hasColumn(table, column));
  const incomplete = (Object.keys(REQUIRED_COLUMNS) as NeededTable[]).filter(
    (table) => found.has(table) && missingIn(table).length > 0,
  );
  return {
    isUsable: (table) => found.has(table) && missingIn(table).length === 0,
    hasColumn,
    blockers: incomplete.map((table) =>
      missingEvidence(`the table ${table} has no column ${missingIn(table).join(', ')}`),
    ),
  };
}
