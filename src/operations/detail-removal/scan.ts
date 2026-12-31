// Reads the facts of the rule (rule.ts) out of a site's state database, one row at a time: a stored body can have
// megabytes, and what stays in memory of an operation is a few words. Nothing is written.
//
// A cleaning asks for the facts again and again: it gives the rows that it knows (known-rows.ts), and only the others
// are read.
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { deliverySchema } from '../../core/operations/schemas.js';
import type { LinkKind } from '../../core/operations/table.js';
import type { InvalidationRowState } from '../../publish/db.js';
import type { KnownRows } from './known-rows.js';
import { type JsonRecord, intentSaving, isRecord, syncSaving } from './removable-lists.js';
import { type Blocker, type OperationFact, shown } from './rule.js';
import { type StateTables, missingEvidence, readStateTables } from './state-tables.js';

type Row = Record<string, SQLOutputValue>;

/** Bytes of the large columns, whole: what goes and what stays. */
export interface StoredBytes {
  results: number;
  intents: number;
  purgeLists: number;
  branchOperations: number;
}

export interface StateFacts {
  facts: OperationFact[];
  waiting: Set<string>;
  /** What could not be read, or not be proven. */
  blockers: Blocker[];
}

export interface StateScan extends StateFacts {
  stored: StoredBytes;
  /** The database, and the pages inside it that are free for new rows. */
  database: { bytes: number; reusableBytes: number };
}

/** Whose state it is. An adopted installation's older publications carry the name that the site had before. */
export interface ScannedSite {
  id: string;
  mayHaveOtherNames: boolean;
}

/** What one row says. */
export interface ReadRow {
  fact: OperationFact;
  isDeliveryPending: boolean;
}

/** The tables whose rows are worth remembering. */
export type LargeTable = 'operations' | 'core_operations';

interface Reading {
  db: DatabaseSync;
  site: ScannedSite;
  tables: StateTables;
  scan: StateFacts;
  known: KnownRows | null;
}

/** Why one row cannot be used. */
class RowProblem extends Error {}
class OtherSite extends RowProblem {}

function parsed(text: SQLOutputValue | undefined, column: string): unknown {
  if (text === null) return null;
  try {
    if (typeof text === 'string') return JSON.parse(text);
  } catch {
    // Said below, without the words of the parser: they quote the record.
  }
  throw new RowProblem(`its record cannot be read (${column})`);
}

function timeOf(value: SQLOutputValue | undefined, column: string): number {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) throw new RowProblem(`its time cannot be read (${column})`);
  return at;
}

const RELEASE_ID = /^sr_[0-9a-f]{32}$/;

/** Null also when the target is not whole: a generation without its release proves nothing. */
export function releaseOf({ channel, target }: JsonRecord): OperationFact['release'] {
  if (!isRecord(target) || (channel !== 'live' && channel !== 'preview')) return null;
  const { generation, site_release: release } = target;
  if (typeof release !== 'string' || !RELEASE_ID.test(release)) return null;
  return typeof generation === 'number' && Number.isSafeInteger(generation) ? { channel, generation } : null;
}

type Read = (row: Row) => ReadRow;

/** Hands over what each row says; the rows that cannot be used, with the reason. */
function eachRow(db: DatabaseSync, sql: string, read: Read, use: (found: ReadRow, place: number) => void): Blocker[] {
  const problems: Blocker[] = [];
  for (const row of db.prepare(sql).iterate() as Iterable<Row>) {
    try {
      use(read(row), Number(row.place));
    } catch (error) {
      if (!(error instanceof RowProblem)) throw error;
      const reason = error instanceof OtherSite ? 'other-site' : 'unreadable';
      problems.push({ reason, operation: String(row.id), detail: error.message });
    }
  }
  return problems;
}

/** Brings the known rows of a table up to date; the rows that cannot be used. */
function refresh(db: DatabaseSync, known: KnownRows, table: LargeTable, sql: string, read: Read): Blocker[] {
  const readOthers = (): Blocker[] =>
    eachRow(db, `${sql} ${known.othersIn(table)}`, read, (found, place) => known.keep(table, place, found));
  const problems = readOthers();
  if (known.isWhole(table, problems.length)) return problems;
  known.forget(table); // a row is gone, or cannot be used any more
  const all = readOthers();
  if (!known.isWhole(table, all.length)) throw new Error(`the table ${table} cannot be followed`);
  return all;
}

/** Adds the fact of each row of the table; a row that cannot be used is a blocker with its reason. */
function collect({ db, scan, known }: Reading, table: LargeTable, sql: string, read: Read): void {
  const add = ({ fact, isDeliveryPending }: ReadRow): void => {
    scan.facts.push(fact);
    if (isDeliveryPending) scan.waiting.add(fact.id);
  };
  if (known === null) {
    scan.blockers.push(...eachRow(db, sql, read, add));
    return;
  }
  scan.blockers.push(...refresh(db, known, table, sql, read));
  for (const row of known.rowsOf(table)) add(row);
}

/** The mark of a row whose lists are gone; NULL in a table from before the column. */
const markIn = (tables: StateTables, table: LargeTable): string =>
  tables.hasColumn(table, 'details_removed_at') ? `${table}.details_removed_at` : 'NULL';

const publisherRows = (tables: StateTables): string => `
  SELECT operations.rowid AS place, operations.operation_id AS id, operations.kind, operations.state,
         operations.updated_at, ${markIn(tables, 'operations')} AS removed_at, operations.intent
  FROM operations`;

function publisherRow(row: Row, { id: site, mayHaveOtherNames }: ScannedSite): ReadRow {
  const intent = parsed(row.intent, 'intent');
  if (!isRecord(intent)) throw new RowProblem('its record cannot be read (intent)');
  if (!mayHaveOtherNames && intent.site !== undefined && intent.site !== site) {
    throw new OtherSite(`it belongs to the site ${shown(intent.site)}`);
  }
  const text = String(row.intent);
  const fact: OperationFact = {
    table: 'operations',
    id: String(row.id),
    kind: String(row.kind),
    state: String(row.state),
    at: timeOf(row.updated_at, 'updated_at'),
    release: releaseOf(intent),
    size: Buffer.byteLength(text),
    saved: row.removed_at === null ? intentSaving(text, intent) : 0,
  };
  return { fact, isDeliveryPending: false };
}

const BRANCH_ROWS =
  'SELECT operation_id AS id, kind, state, updated_at, json_valid(intent) AS ok FROM branch_operations';

function branchRow(row: Row): ReadRow {
  if (row.ok !== 1) throw new RowProblem('its record cannot be read (intent)');
  const { id, kind, state } = row;
  const at = timeOf(row.updated_at, 'updated_at');
  const names = { id: String(id), kind: String(kind), state: String(state) };
  return {
    fact: { table: 'branch_operations', ...names, at, release: null, size: 0, saved: 0 },
    isDeliveryPending: false,
  };
}

// Only the result of a sync has lists; the other JSON columns are checked where they are, not handed over. They come
// before the end of an operation, so a row that has ended with the same outcome has the same ones.
const isJson = (column: string): string => `json_valid(COALESCE(core_operations.${column}, 'null'))`;
const CHECKED = `
  CASE WHEN core_operations.kind = 'sync' THEN 1 ELSE ${isJson('result')} END
  AND ${['steps', 'warnings', 'error', 'input'].map(isJson).join(' AND ')}`;
const coreRows = (tables: StateTables): string => `
  SELECT core_operations.rowid AS place, core_operations.id, core_operations.kind, core_operations.site,
         core_operations.state, core_operations.finished_at, core_operations.delivery,
         ${markIn(tables, 'core_operations')} AS removed_at,
         CASE WHEN core_operations.kind = 'sync' THEN core_operations.result END AS result, ${CHECKED} AS ok
  FROM core_operations`;

const UNFINISHED: ReadonlySet<unknown> = new Set(['queued', 'running', 'unknown']);

function isPending(row: Row): boolean {
  const value = parsed(row.delivery, 'delivery');
  if (value === null) return false;
  const delivery = deliverySchema.safeParse(value);
  if (!delivery.success) throw new RowProblem('its record cannot be read (delivery)');
  return delivery.data.state === 'pending';
}

function savedBySync(row: Row): number {
  const result = parsed(row.result, 'result');
  if (result === null) return 0;
  const saved = syncSaving(String(row.result), result);
  if (saved === null) throw new RowProblem('its record cannot be read (result)');
  return row.removed_at === null ? saved : 0;
}

/** The fact of a row of core. An open one has no end yet: the rule stops at its state, not at its time. */
function coreRow(row: Row, site: string): ReadRow {
  if (row.site !== site) throw new OtherSite(`it belongs to the site ${shown(row.site)}`);
  if (row.ok !== 1) throw new RowProblem('its record cannot be read');
  const fact: OperationFact = {
    table: 'core_operations',
    id: String(row.id),
    kind: String(row.kind),
    state: String(row.state),
    at: UNFINISHED.has(row.state) ? 0 : timeOf(row.finished_at, 'finished_at'),
    release: null,
    size: typeof row.result === 'string' ? Buffer.byteLength(row.result) : 0,
    saved: savedBySync(row),
  };
  return { fact, isDeliveryPending: isPending(row) };
}

/** Reads the operations of core; the ones whose delivery is pending. */
function readCore(reading: Reading): ReadonlySet<string> {
  if (!reading.tables.isUsable('core_operations')) return new Set();
  collect(reading, 'core_operations', coreRows(reading.tables), (row) => coreRow(row, reading.site.id));
  return new Set(reading.scan.waiting);
}

const LINK_KINDS: Record<LinkKind, true> = { intent: true, attempt: true, branch: true, 'branch-delete': true };

const KNOWN_LINKS = Object.keys(LINK_KINDS);

/** The links that say something is wrong: of an unknown kind, or to a publication from an operation that is gone. */
const wrongLinks = (hasOperations: boolean): string => {
  const isGone = hasOperations
    ? 'NOT EXISTS (SELECT 1 FROM core_operations WHERE id = core_operation_links.operation_id)'
    : '1';
  return `
    SELECT operation_id, kind FROM core_operation_links
    WHERE kind NOT IN (${KNOWN_LINKS.map(() => '?').join(', ')}) OR (kind = 'intent' AND ${isGone})`;
};

function linkBlocker({ operation_id: id, kind }: Row): Blocker {
  const operation = String(id);
  if (Object.hasOwn(LINK_KINDS, String(kind))) {
    const detail = 'it is linked to a publication, but its own record is missing: its cache refresh may be pending';
    return { reason: 'missing-evidence', operation, detail };
  }
  const detail = `the kind ${shown(kind)} of one of its links is not known to this version`;
  return { reason: 'unknown-kind', operation, detail };
}

/** The publications that pending deliveries hold. A delivery that does not lead to one blocks the site. */
function readLinks({ db, tables, scan }: Reading, pending: ReadonlySet<string>): void {
  const hasLinks = tables.isUsable('core_operation_links');
  if (hasLinks) {
    const wrong = db.prepare(wrongLinks(tables.isUsable('core_operations'))).iterate(...KNOWN_LINKS);
    for (const row of wrong as Iterable<Row>) scan.blockers.push(linkBlocker(row));
  }
  const links = hasLinks
    ? db.prepare("SELECT ref FROM core_operation_links WHERE operation_id = ? AND kind = 'intent'")
    : null;
  const detail = 'its cache refresh is pending, and no link says of which publication';
  for (const operation of pending) {
    const publications = links?.all(operation) ?? [];
    for (const { ref } of publications) scan.waiting.add(String(ref));
    if (publications.length === 0) scan.blockers.push({ reason: 'missing-evidence', operation, detail });
  }
}

const REFRESH_STATES: Record<InvalidationRowState, 'pending' | 'settled'> = {
  pending: 'pending',
  acked: 'settled',
  skipped: 'settled',
  not_required: 'settled',
};
const SETTLED_REFRESHES = Object.entries(REFRESH_STATES).flatMap(([state, is]) => (is === 'settled' ? [state] : []));
const OPEN_REFRESHES = `
  SELECT DISTINCT operation_id, state FROM invalidations
  WHERE state NOT IN (${SETTLED_REFRESHES.map(() => '?').join(', ')})`;

function readRefreshes({ db, tables, scan }: Reading): void {
  if (!tables.isUsable('invalidations')) {
    const detail = 'the table invalidations, with the pending cache refreshes, cannot be used';
    scan.blockers.push(missingEvidence(detail));
    return;
  }
  for (const row of db.prepare(OPEN_REFRESHES).iterate(...SETTLED_REFRESHES)) {
    const operation = String(row.operation_id);
    scan.waiting.add(operation);
    if (row.state === 'pending') continue;
    const detail = `the state ${shown(row.state)} of a cache refresh is not known to this version`;
    scan.blockers.push({ reason: 'unknown-state', operation, detail });
  }
}

function readPublisher(reading: Reading): void {
  const { db, tables } = reading;
  if (!tables.isUsable('operations')) return;
  collect(reading, 'operations', publisherRows(tables), (row) => publisherRow(row, reading.site));
  const hasRows = db.prepare('SELECT 1 FROM operations LIMIT 1').get() !== undefined;
  if (hasRows) readRefreshes(reading);
}

function storedBytes(db: DatabaseSync, tables: StateTables): StoredBytes {
  const sum = (table: string, column: string): number => {
    if (!tables.hasColumn(table, column)) return 0;
    return Number(db.prepare(`SELECT COALESCE(SUM(octet_length(${column})), 0) AS bytes FROM ${table}`).get()?.bytes);
  };
  return {
    results: sum('core_operations', 'result'),
    intents: sum('operations', 'intent'),
    purgeLists: sum('purge_log', 'urls') + sum('invalidations', 'urls'),
    branchOperations: sum('branch_operations', 'intent'),
  };
}

export function databaseBytes(db: DatabaseSync): StateScan['database'] {
  const pragma = (name: string): number => Number(db.prepare(`PRAGMA ${name}`).get()?.[name]);
  const pageSize = pragma('page_size');
  return { bytes: pragma('page_count') * pageSize, reusableBytes: pragma('freelist_count') * pageSize };
}

/**
 * The facts of the site, inside a transaction of the caller: all of one moment. `known`: the rows that this connection
 * read before; they are brought up to date.
 */
export function readFacts(db: DatabaseSync, site: ScannedSite, known: KnownRows | null = null): StateFacts {
  const tables = readStateTables(db);
  const scan: StateFacts = { facts: [], waiting: new Set(), blockers: [...tables.blockers] };
  const reading = { db, site, tables, scan, known };
  readLinks(reading, readCore(reading));
  readPublisher(reading);
  if (tables.isUsable('branch_operations')) {
    scan.blockers.push(...eachRow(db, BRANCH_ROWS, branchRow, ({ fact }) => scan.facts.push(fact)));
  }
  return scan;
}

/** The facts and the sizes of the site, in one transaction. */
export function scanState(db: DatabaseSync, site: ScannedSite): StateScan {
  db.exec('BEGIN');
  try {
    const stored = storedBytes(db, readStateTables(db));
    return { ...readFacts(db, site), stored, database: databaseBytes(db) };
  } finally {
    rollBack(db);
  }
}
