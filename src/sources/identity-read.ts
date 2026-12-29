// Reading the identity state (identity.ts): row parsing and the read-only queries.
import type { DatabaseSync } from 'node:sqlite';

import type {
  Acceptance,
  BindingBasis,
  BindingRow,
  IdentityState,
  LedgerHead,
  LedgerRow,
  LedgerState,
  RetiredSource,
  SourceIdRow,
} from './identity-schema.js';
import { openStateReadOnly } from './state-db.js';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const integer = (value: unknown): number | null =>
  typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null;
const isBasis = (value: unknown): value is BindingBasis =>
  value === 'adopted-live' || value === 'accepted' || value === 'primary' || value === 'qualified';
const isChannel = (value: unknown): value is LedgerHead['channel'] => value === 'live' || value === 'preview';
const isLedgerState = (value: unknown): value is LedgerState =>
  value === 'observed' || value === 'bound' || value === 'published';
const nullableString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function toBinding(value: unknown): BindingRow {
  if (
    !isRecord(value) ||
    typeof value.site !== 'string' ||
    typeof value.source !== 'string' ||
    typeof value.native_id !== 'string' ||
    typeof value.page_id !== 'string' ||
    !isBasis(value.basis) ||
    typeof value.created_at !== 'string'
  ) {
    throw new Error('source_bindings row is malformed');
  }
  return {
    site: value.site,
    source: value.source,
    native_id: value.native_id,
    page_id: value.page_id,
    basis: value.basis,
    created_at: value.created_at,
  };
}

function toSourceId(value: unknown): SourceIdRow {
  if (
    !isRecord(value) ||
    typeof value.site !== 'string' ||
    typeof value.source !== 'string' ||
    typeof value.plugin !== 'string' ||
    (value.binding !== null && typeof value.binding !== 'string') ||
    typeof value.created_at !== 'string'
  ) {
    throw new Error('source_ids row is malformed');
  }
  return {
    site: value.site,
    source: value.source,
    plugin: value.plugin,
    binding: value.binding,
    created_at: value.created_at,
  };
}

function toLedger(value: unknown): LedgerRow {
  const generation = isRecord(value) ? integer(value.generation) : null;
  if (
    !isRecord(value) ||
    typeof value.page_id !== 'string' ||
    !isLedgerState(value.state) ||
    generation === null ||
    typeof value.first_seen !== 'string'
  )
    throw new Error('page_ledger row is malformed');
  return {
    page_id: value.page_id,
    owner: nullableString(value.owner),
    native_id: nullableString(value.native_id),
    state: value.state,
    path: nullableString(value.path),
    live_path: nullableString(value.live_path),
    preview_path: nullableString(value.preview_path),
    generation,
    first_seen: value.first_seen,
  };
}

function toAcceptance(value: unknown): Acceptance {
  if (
    !isRecord(value) ||
    typeof value.page_id !== 'string' ||
    typeof value.to_source !== 'string' ||
    typeof value.accepted_at !== 'string' ||
    typeof value.accepted_by !== 'string'
  )
    throw new Error('ownership_acceptances row is malformed');
  return {
    page_id: value.page_id,
    from_owner: nullableString(value.from_owner),
    to_source: value.to_source,
    accepted_at: value.accepted_at,
    accepted_by: value.accepted_by,
  };
}

function toHead(value: unknown): LedgerHead {
  const generation = isRecord(value) ? integer(value.generation) : null;
  if (!isRecord(value) || !isChannel(value.channel) || typeof value.site_release !== 'string' || generation === null)
    throw new Error('ledger_heads row is malformed');
  return { channel: value.channel, site_release: value.site_release, generation };
}

function toRetired(value: unknown): RetiredSource {
  if (
    !isRecord(value) ||
    typeof value.source !== 'string' ||
    typeof value.plugin !== 'string' ||
    typeof value.retired_at !== 'string' ||
    typeof value.retired_by !== 'string'
  )
    throw new Error('retired_sources row is malformed');
  return {
    source: value.source,
    plugin: value.plugin,
    retired_at: value.retired_at,
    retired_by: value.retired_by,
    checked_preview: nullableString(value.checked_preview),
  };
}

/** The page's current paths (live and preview now), else its last known path. */
export function currentPaths(row: Pick<LedgerRow, 'path' | 'live_path' | 'preview_path'>): string[] {
  const now = [...new Set([row.live_path, row.preview_path].filter((p): p is string => p !== null))];
  return now.length ? now : row.path === null ? [] : [row.path];
}

export const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** Page ID → the source item it is bound to. */
export function bindingsByPage(db: DatabaseSync, site: string): Map<string, { source: string; native_id: string }> {
  if (!hasTable(db, 'source_bindings')) return new Map();
  const rows = db.prepare('SELECT source, native_id, page_id FROM source_bindings WHERE site = ?').all(site);
  return new Map(
    rows.map((row) => [String(row.page_id), { source: String(row.source), native_id: String(row.native_id) }]),
  );
}

/** The sources of the site taken out for good, oldest first; none in a database from before there were any. */
export function readRetiredSources(db: DatabaseSync, site: string): RetiredSource[] {
  if (!hasTable(db, 'retired_sources')) return [];
  const columns = 'source, plugin, retired_at, retired_by, checked_preview';
  return db
    .prepare(`SELECT ${columns} FROM retired_sources WHERE site = ? ORDER BY retired_at, source`)
    .all(site)
    .map(toRetired);
}

/** The identity state of a site (the tables must exist). */
export function readIdentityState(db: DatabaseSync, site: string): IdentityState {
  const bindings = db
    .prepare(
      'SELECT site, source, native_id, page_id, basis, created_at FROM source_bindings WHERE site = ? ORDER BY source, native_id',
    )
    .all(site)
    .map(toBinding);
  const sourceIds = db
    .prepare('SELECT site, source, plugin, binding, created_at FROM source_ids WHERE site = ? ORDER BY source')
    .all(site)
    .map(toSourceId);
  const ledger = db
    .prepare(
      'SELECT page_id, owner, native_id, state, path, live_path, preview_path, generation, first_seen FROM page_ledger WHERE site = ? ORDER BY page_id',
    )
    .all(site)
    .map(toLedger);
  const acceptances = db
    .prepare(
      'SELECT page_id, from_owner, to_source, accepted_at, accepted_by FROM ownership_acceptances WHERE site = ? ORDER BY page_id',
    )
    .all(site)
    .map(toAcceptance);
  const heads = db
    .prepare('SELECT channel, site_release, generation FROM ledger_heads WHERE site = ? ORDER BY channel')
    .all(site)
    .map(toHead);
  const marker: unknown = db
    .prepare("SELECT value FROM source_meta WHERE site = ? AND key = 'ledger_backfilled_at'")
    .get(site);
  return {
    bindings,
    sourceIds,
    ledger,
    acceptances,
    heads,
    retired: readRetiredSources(db, site),
    backfilledAt: isRecord(marker) && typeof marker.value === 'string' ? marker.value : null,
  };
}

export const EMPTY_IDENTITY: IdentityState = Object.freeze({
  bindings: [],
  sourceIds: [],
  ledger: [],
  acceptances: [],
  heads: [],
  retired: [],
  backfilledAt: null,
});

/**
 * The identity state without writing anything: empty when the database or
 * its tables do not exist yet (read-only commands such as `page check`).
 */
export async function readIdentityFile(dbPath: string, site: string): Promise<IdentityState> {
  // Read-only, with a bounded busy timeout: never creates, migrates or writes the database.
  const db = await openStateReadOnly(dbPath);
  if (!db) return EMPTY_IDENTITY;
  try {
    return identityIn(db, site);
  } finally {
    db.close();
  }
}

/** The identity state in an open database, as it is: also one without the tables, or with older ones. */
export function identityIn(db: DatabaseSync, site: string): IdentityState {
  if (!hasTable(db, 'source_bindings')) return EMPTY_IDENTITY;
  if (hasTable(db, 'page_ledger')) return readIdentityState(db, site);
  // A round-1 draft database, read as it is (converted on the next write).
  const bindings = db
    .prepare('SELECT site, source, native_id, page_id, basis, created_at FROM source_bindings WHERE site = ?')
    .all(site)
    .map(toBinding);
  return {
    ...EMPTY_IDENTITY,
    bindings,
    ledger: bindings.map((b) => ({
      page_id: b.page_id,
      owner: b.source,
      native_id: b.native_id,
      state: 'bound' as const,
      path: null,
      live_path: null,
      preview_path: null,
      generation: 0,
      first_seen: b.created_at,
    })),
  };
}

/** True when the publisher has ever run an operation in this database (evidence it is the site's own state). */
export function publisherHasHistory(db: DatabaseSync): boolean {
  if (!hasTable(db, 'operations')) return false;
  const row: unknown = db.prepare('SELECT COUNT(*) AS n FROM operations').get();
  return isRecord(row) && (integer(row.n) ?? 0) > 0;
}
