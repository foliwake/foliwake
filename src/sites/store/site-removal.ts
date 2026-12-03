// The SQL of `SiteStore.remove` (types.ts): a site leaves the database for good. It is refused while
// a membership narrowed to the site, an open invitation naming it or a CI key of it remains: a new site
// with the same id would otherwise inherit that access. The row and its revisions go (a new site with the
// id starts again at revision 1); the audit keeps who removed it, when, and its last revision.
import type { DatabaseSync } from 'node:sqlite';

import type { SiteReferences, SiteRemoval, SiteRemoveResult } from './types.js';

type Row = Record<string, string | number | null>;

const tableExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const namesSite = (sites: unknown, id: string): boolean => {
  try {
    const list = JSON.parse(String(sites)) as unknown;
    return Array.isArray(list) && list.includes(id);
  } catch {
    return false;
  }
};

function count(db: DatabaseSync, sql: string, ...values: Array<string | number>): number {
  return Number((db.prepare(sql).get(...values) as Row).n);
}

/** Who still names the site; CI keys only when their table exists (it is made on first use). */
export function siteReferences(db: DatabaseSync, id: string, now: number): SiteReferences {
  const memberships = count(db, 'SELECT count(*) AS n FROM membership_sites WHERE site = ?', id);
  const open =
    'SELECT sites FROM invitations WHERE sites IS NOT NULL AND accepted_at IS NULL AND revoked_at IS NULL ' +
    'AND expires_at >= ?';
  const invitations = (db.prepare(open).all(now) as Row[]).filter((row) => namesSite(row.sites, id)).length;
  const keys = tableExists(db, 'ci_keys')
    ? (db.prepare('SELECT sites FROM ci_keys WHERE revoked_at IS NULL').all() as Row[])
    : [];
  return { memberships, invitations, ciKeys: keys.filter((row) => namesSite(row.sites, id)).length };
}

const referenced = (references: SiteReferences): boolean =>
  references.memberships + references.invitations + references.ciKeys > 0;

function auditRemoval(db: DatabaseSync, removal: SiteRemoval, org: string, at: number): void {
  const account = removal.actor.startsWith('account:') ? removal.actor.slice('account:'.length) : null;
  const details = {
    site: removal.id,
    revision: removal.expectRevision,
    ...removal.details,
    ...(account ? {} : { by: removal.actor }),
  };
  db.prepare('INSERT INTO audit (at, account_id, action, org, details) VALUES (?, ?, ?, ?, ?)').run(
    at,
    account,
    'site.delete',
    org,
    JSON.stringify(details),
  );
}

/** Inside the caller's write transaction; `storeRevision` is the store's revision now. */
export function removeSite(
  db: DatabaseSync,
  removal: SiteRemoval,
  at: number,
  storeRevision: number,
): SiteRemoveResult {
  const row = db.prepare('SELECT org, revision FROM sites WHERE id = ?').get(removal.id) as Row | undefined;
  const current = row ? Number(row.revision) : null;
  if (!row || current !== removal.expectRevision) return { ok: false, reason: 'conflict', current };
  const references = siteReferences(db, removal.id, at);
  if (referenced(references)) return { ok: false, reason: 'referenced', references };
  const org = String(row.org);
  db.prepare('DELETE FROM sites WHERE id = ?').run(removal.id);
  db.prepare('DELETE FROM site_revisions WHERE site = ?').run(removal.id);
  auditRemoval(db, removal, org, at);
  db.prepare("UPDATE site_store SET value = ? WHERE key = 'revision'").run(storeRevision + 1);
  return { ok: true, revision: storeRevision + 1, org };
}
