// Writing the identity state under the state lease (identity.ts): tables, verify, bindings, acceptances.
import type { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../shared/sqlite-transaction.js';
import { type Ownership, ownsPath } from './config.js';
import type { BindOutcome } from './identity.js';
import { type BindingRow, IDENTITY_SCHEMA, type PublishedPages } from './identity-schema.js';
import { currentPaths, hasTable, integer, isRecord, readIdentityState } from './identity-read.js';
import { bumpLedgerSeq, ensureDbInstance } from './provenance.js';

/**
 * Creates the identity tables when missing (call under the state lease).
 * Unreleased draft tables (`source_pages`, `page_reservations`) are folded
 * into the new ones once; the bindings' basis constraint is widened.
 */
export function ensureIdentityTables(db: DatabaseSync, site: string): void {
  const hadBindings = hasTable(db, 'source_bindings');
  if (hadBindings) {
    const ddl: unknown = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'source_bindings'")
      .get();
    if (isRecord(ddl) && typeof ddl.sql === 'string' && !ddl.sql.includes("'accepted'")) {
      // Round-1 draft schema: rebuild with the widened CHECK, rows kept.
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('ALTER TABLE source_bindings RENAME TO source_bindings_draft');
        db.exec(IDENTITY_SCHEMA);
        db.exec('INSERT INTO source_bindings SELECT * FROM source_bindings_draft');
        db.exec('DROP TABLE source_bindings_draft');
        db.exec('COMMIT');
      } catch (error) {
        rollBack(db);
        throw error;
      }
    }
  }
  db.exec(IDENTITY_SCHEMA);
  db.exec('BEGIN IMMEDIATE');
  try {
    const at = new Date().toISOString();
    if (hasTable(db, 'source_pages')) {
      db.prepare(
        "INSERT OR IGNORE INTO source_bindings (site, source, native_id, page_id, basis, created_at) SELECT ?, source, native_id, page_id, CASE WHEN page_id = native_id THEN 'primary' ELSE 'qualified' END, created_at FROM source_pages",
      ).run(site);
      db.exec('DROP TABLE source_pages');
    }
    if (hasTable(db, 'page_reservations')) {
      db.prepare(
        "INSERT OR IGNORE INTO page_ledger (site, page_id, owner, native_id, state, path, generation, first_seen, updated_at) SELECT site, page_id, NULL, NULL, 'observed', path, generation, recorded_at, recorded_at FROM page_reservations WHERE site = ?",
      ).run(site);
      db.exec('DROP TABLE page_reservations');
    }
    // Every binding is a ledger reservation (draft databases had none).
    db.prepare(
      "INSERT OR IGNORE INTO page_ledger (site, page_id, owner, native_id, state, path, generation, first_seen, updated_at) SELECT site, page_id, source, native_id, 'bound', NULL, 0, created_at, ? FROM source_bindings WHERE site = ?",
    ).run(at, site);
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/**
 * Verify (under the lease): records every page of a store read in the
 * ledger. Missing IDs are inserted (`observed`, or owned when a binding
 * exists); known ones get the higher generation and its path, and `bound`
 * becomes `published`. Nothing is ever removed and no owner changes. An
 * older read never moves a head back (or a path).
 */
export function applyPublishedPages(
  db: DatabaseSync,
  site: string,
  read: PublishedPages,
  now: () => Date,
  { backfill }: { backfill: boolean },
): void {
  const at = now().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const bound = new Map<string, { source: string; native: string }>();
    for (const row of db.prepare('SELECT source, native_id, page_id FROM source_bindings WHERE site = ?').all(site)) {
      if (
        isRecord(row) &&
        typeof row.page_id === 'string' &&
        typeof row.source === 'string' &&
        typeof row.native_id === 'string'
      )
        bound.set(row.page_id, { source: row.source, native: row.native_id });
    }
    const insert = db.prepare(
      'INSERT OR IGNORE INTO page_ledger (site, page_id, owner, native_id, state, path, generation, first_seen, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    // `path` is the page's path in the highest release it was seen in (its current path), never an older one.
    const update = db.prepare(
      "UPDATE page_ledger SET state = CASE WHEN owner IS NULL THEN 'observed' ELSE 'published' END, path = CASE WHEN generation <= ? THEN ? ELSE path END, generation = MAX(generation, ?), updated_at = ? WHERE site = ? AND page_id = ?",
    );
    const history = db.prepare(
      'INSERT INTO page_paths (site, page_id, path, first_generation, last_generation) VALUES (?, ?, ?, ?, ?) ON CONFLICT(site, page_id, path) DO UPDATE SET first_generation = MIN(first_generation, excluded.first_generation), last_generation = MAX(last_generation, excluded.last_generation)',
    );
    // Highest generations first, so a page's first insert carries its current path.
    for (const page of [...read.pages].sort((a, b) => b.generation - a.generation)) {
      const owner = bound.get(page.page_id);
      insert.run(
        site,
        page.page_id,
        owner?.source ?? null,
        owner?.native ?? null,
        owner ? 'published' : 'observed',
        page.path,
        page.generation,
        at,
        at,
      );
      update.run(page.generation, page.path, page.generation, at, site, page.page_id);
      history.run(site, page.page_id, page.path, page.generation, page.generation);
    }
    // Where each page is now (status only; identity never changes here).
    for (const channel of ['live', 'preview'] as const) {
      const head = read.heads[channel];
      const known: unknown = db
        .prepare('SELECT generation FROM ledger_heads WHERE site = ? AND channel = ?')
        .get(site, channel);
      const knownGeneration = isRecord(known) ? (integer(known.generation) ?? 0) : 0;
      if (!head || head.generation < knownGeneration) continue;
      const column = channel === 'live' ? 'live_path' : 'preview_path';
      db.prepare(`UPDATE page_ledger SET ${column} = NULL WHERE site = ?`).run(site);
      const set = db.prepare(`UPDATE page_ledger SET ${column} = ? WHERE site = ? AND page_id = ?`);
      for (const page of read.pages)
        if (page.channel === channel && page.current) set.run(page.path, site, page.page_id);
    }
    const head = db.prepare(
      'INSERT INTO ledger_heads (site, channel, site_release, generation, verified_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(site, channel) DO UPDATE SET site_release = excluded.site_release, generation = excluded.generation, verified_at = excluded.verified_at WHERE excluded.generation >= ledger_heads.generation',
    );
    for (const h of [read.heads.live, read.heads.preview])
      if (h) head.run(site, h.channel, h.site_release, h.generation, at);
    if (backfill)
      db.prepare("INSERT OR IGNORE INTO source_meta (site, key, value) VALUES (?, 'ledger_backfilled_at', ?)").run(
        site,
        at,
      );
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/** New binding rows of an outcome (to commit before any store write or selection). */
export function newBindingRows(site: string, outcome: BindOutcome, now: () => Date): BindingRow[] {
  const at = now().toISOString();
  return [...outcome.assigned.entries()]
    .filter(([, r]) => !r.existing)
    .map(([key, r]) => {
      const parsed: unknown = JSON.parse(key);
      const isPair = Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string';
      const [source, native] = isPair ? [parsed[0] as string, parsed[1] as string] : ['', ''];
      return { site, source, native_id: native, page_id: r.pageId, basis: r.basis, created_at: at };
    })
    .sort((a, b) => (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0));
}

/**
 * Commits new bindings, their ledger reservations and the sources' identity
 * rows in one transaction, before any store write or selection (under the
 * lease). A UNIQUE/primary-key violation (another job took an ID meanwhile)
 * throws: the caller fails the job and never reassigns.
 */
export function commitBindings(
  db: DatabaseSync,
  site: string,
  rows: readonly BindingRow[],
  sources: ReadonlyArray<{ source: string; plugin: string; binding: string | null }>,
  now: () => Date,
  paths: ReadonlyMap<string, string> = new Map(),
): void {
  const at = now().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const insert = db.prepare(
      'INSERT INTO source_bindings (site, source, native_id, page_id, basis, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const reserve = db.prepare(
      "INSERT INTO page_ledger (site, page_id, owner, native_id, state, path, generation, first_seen, updated_at) VALUES (?, ?, ?, ?, 'bound', ?, 0, ?, ?) ON CONFLICT(site, page_id) DO UPDATE SET owner = excluded.owner, native_id = excluded.native_id, state = CASE WHEN page_ledger.state = 'observed' THEN 'published' ELSE page_ledger.state END, updated_at = excluded.updated_at WHERE page_ledger.owner IS NULL OR page_ledger.owner = excluded.owner",
    );
    for (const row of rows) {
      insert.run(site, row.source, row.native_id, row.page_id, row.basis, row.created_at);
      const changed = reserve.run(site, row.page_id, row.source, row.native_id, paths.get(row.page_id) ?? null, at, at);
      if (Number(changed.changes) === 0)
        throw new Error(`page id ${row.page_id} is owned by another source in the ledger`);
    }
    if (rows.length) {
      ensureDbInstance(db, site);
      bumpLedgerSeq(db, site);
    }
    const upsert = db.prepare(
      'INSERT INTO source_ids (site, source, plugin, binding, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(site, source) DO UPDATE SET binding = COALESCE(source_ids.binding, excluded.binding)',
    );
    for (const s of sources) upsert.run(site, s.source, s.plugin, s.binding, at);
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/**
 * Records the operator's explicit acceptance that `toSource` takes over the
 * published pages whose owner was never established, at paths it owns
 * (single-folder publications). Returns the accepted
 * page IDs; already-owned or ambiguous pages are never transferred.
 */
export function acceptOwnership(
  db: DatabaseSync,
  site: string,
  {
    toSource,
    ownership,
    otherSources,
    acceptedBy,
    now,
  }: {
    toSource: string;
    ownership: readonly Ownership[];
    otherSources: ReadonlyArray<{ id: string; ownership: readonly Ownership[] }>;
    acceptedBy: string;
    now: () => Date;
  },
): { accepted: string[]; skipped: Array<{ page_id: string; reason: string }> } {
  const state = readIdentityState(db, site);
  const acceptances = new Map(state.acceptances.map((acceptance) => [acceptance.page_id, acceptance]));
  const accepted: string[] = [];
  const skipped: Array<{ page_id: string; reason: string }> = [];
  const at = now().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO ownership_acceptances (site, page_id, from_owner, to_source, accepted_at, accepted_by) VALUES (?, ?, NULL, ?, ?, ?)',
    );
    for (const row of state.ledger) {
      if (row.owner !== null) continue;
      // Only the page's current paths count (live and preview now); an old path never decides the owner.
      const current = currentPaths(row);
      if (current.length === 0 || !current.some((p) => ownsPath(ownership, p))) continue;
      const owners = new Set(
        current.flatMap((p) =>
          [toSource, ...otherSources.map((s) => s.id)].filter((id) =>
            ownsPath(id === toSource ? ownership : (otherSources.find((s) => s.id === id)?.ownership ?? []), p),
          ),
        ),
      );
      if (owners.size !== 1 || !current.every((p) => ownsPath(ownership, p))) {
        skipped.push({
          page_id: row.page_id,
          reason: `its current paths (${current.join(', ')}) are not all owned by source "${toSource}" alone; nothing was assigned`,
        });
        continue;
      }
      const existing = acceptances.get(row.page_id);
      if (existing && existing.to_source !== toSource) {
        skipped.push({ page_id: row.page_id, reason: `already accepted by source "${existing.to_source}"` });
        continue;
      }
      insert.run(site, row.page_id, toSource, at, acceptedBy);
      accepted.push(row.page_id);
    }
    if (accepted.length) bumpLedgerSeq(db, site);
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
  return { accepted, skipped };
}
