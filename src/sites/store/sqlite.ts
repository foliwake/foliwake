// The site store in SQLite (types.ts): tables in the server's own database, the
// file of accounts and organisations (store/open.ts), with a real foreign key
// from a site to its organisation. WAL, so services read while one writes;
// every write is one IMMEDIATE transaction, so two writers never both pass
// their checks. `site_listeners`: the local services to nudge after a change
// (src/sites/notify.ts).
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { ACCOUNTS_SCHEMA } from '../../accounts/store.js';
import { useWal } from '../../shared/sqlite-wal.js';
import { DEFAULT_ORG } from '../org.js';
import { removeSite } from './site-removal.js';
import type { SiteRemoval, SiteRemoveResult } from './types.js';
import type { JsonObject, SiteAction, SiteRevision, SiteStore, SiteWrite, SiteWriteResult, StoredSite } from './types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL REFERENCES organizations(id),
  entry TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sites_org ON sites (org);
CREATE TABLE IF NOT EXISTS site_revisions (
  site TEXT NOT NULL,
  revision INTEGER NOT NULL,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update')),
  entry TEXT NOT NULL,
  PRIMARY KEY (site, revision)
);
CREATE TABLE IF NOT EXISTS site_listeners (
  port INTEGER PRIMARY KEY,
  pid INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS site_store (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
INSERT OR IGNORE INTO site_store (key, value) VALUES ('revision', 0), ('schema', 1);`;

type Row = Record<string, string | number | null>;

const orgOf = (entry: JsonObject): string => (typeof entry.org === 'string' ? entry.org : DEFAULT_ORG);

const siteOf = (row: Row): StoredSite => ({
  id: String(row.id),
  org: String(row.org),
  entry: JSON.parse(String(row.entry)) as JsonObject,
  revision: Number(row.revision),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

export class SqliteSiteStore implements SiteStore {
  readonly #db: DatabaseSync;

  constructor(file: string, private readonly now: () => number = Date.now) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    useWal(this.#db, () => this.#db.exec(`PRAGMA foreign_keys = ON; ${ACCOUNTS_SCHEMA} ${SCHEMA}`));
  }

  #revision(): number {
    return Number((this.#db.prepare("SELECT value FROM site_store WHERE key = 'revision'").get() as Row).value);
  }

  async revision(): Promise<number> {
    return this.#revision();
  }

  async list(): Promise<{ revision: number; sites: StoredSite[] }> {
    // One read transaction: the revision and the rows belong together.
    this.#db.exec('BEGIN');
    try {
      const revision = this.#revision();
      const sites = (this.#db.prepare('SELECT * FROM sites ORDER BY rowid').all() as Row[]).map(siteOf);
      return { revision, sites };
    } finally {
      this.#db.exec('COMMIT');
    }
  }

  async get(id: string): Promise<StoredSite | null> {
    const row = this.#db.prepare('SELECT * FROM sites WHERE id = ?').get(id) as Row | undefined;
    return row ? siteOf(row) : null;
  }

  async history(id: string, limit: number): Promise<SiteRevision[]> {
    const rows = this.#db.prepare('SELECT * FROM site_revisions WHERE site = ? ORDER BY revision DESC LIMIT ?').all(id, limit) as Row[];
    return rows.map((row) => ({ site: String(row.site), revision: Number(row.revision), at: Number(row.at), actor: String(row.actor), action: String(row.action) as SiteAction, entry: JSON.parse(String(row.entry)) as JsonObject }));
  }

  async write(writes: readonly SiteWrite[], { basedOn, actor, action, unchanged }: { basedOn: number; actor: string; action: SiteAction; unchanged: () => boolean }): Promise<SiteWriteResult> {
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = unchanged() ? this.#apply(writes, { basedOn, actor, action }) : ({ ok: false, reason: 'moved', revision: this.#revision() } as const);
      if (result.ok) db.exec('COMMIT');
      else rollBack(db);
      return result;
    } catch (error) {
      rollBack(db);
      throw error;
    }
  }

  #apply(writes: readonly SiteWrite[], { basedOn, actor, action }: { basedOn: number; actor: string; action: SiteAction }): SiteWriteResult {
    const db = this.#db;
    const at = this.now();
    for (const { id, expect } of writes) {
      const row = db.prepare('SELECT revision FROM sites WHERE id = ?').get(id) as Row | undefined;
      const current = row ? Number(row.revision) : null;
      if ('absent' in expect ? current !== null : current !== expect.revision) return { ok: false, reason: 'conflict', site: id, current };
    }
    const revision = this.#revision();
    if (revision !== basedOn) return { ok: false, reason: 'moved', revision };
    for (const { id, entry } of writes) {
      const org = orgOf(entry);
      if (!db.prepare('SELECT 1 FROM organizations WHERE id = ?').get(org)) return { ok: false, reason: 'organization', site: id, org };
    }
    const sites: Record<string, number> = {};
    for (const { id, entry, expect } of writes) {
      const text = JSON.stringify(entry);
      const next = 'absent' in expect ? 1 : expect.revision + 1;
      if ('absent' in expect) db.prepare('INSERT INTO sites (id, org, entry, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(id, orgOf(entry), text, at, at);
      else db.prepare('UPDATE sites SET org = ?, entry = ?, revision = ?, updated_at = ? WHERE id = ?').run(orgOf(entry), text, next, at, id);
      db.prepare('INSERT INTO site_revisions (site, revision, at, actor, action, entry) VALUES (?, ?, ?, ?, ?, ?)').run(id, next, at, actor, action, text);
      sites[id] = next;
    }
    db.prepare("UPDATE site_store SET value = ? WHERE key = 'revision'").run(revision + 1);
    return { ok: true, revision: revision + 1, sites };
  }

  async remove(removal: SiteRemoval): Promise<SiteRemoveResult> {
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = removeSite(db, removal, this.now(), this.#revision());
      if (result.ok) db.exec('COMMIT');
      else rollBack(db);
      return result;
    } catch (error) {
      rollBack(db);
      throw error;
    }
  }

  async writeServerSettings(basedOn: number, apply: () => void): Promise<{ ok: true; revision: number } | { ok: false; revision: number }> {
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const revision = this.#revision();
      if (revision !== basedOn) {
        rollBack(db);
        return { ok: false, revision };
      }
      apply();
      db.prepare("UPDATE site_store SET value = ? WHERE key = 'revision'").run(revision + 1);
      db.exec('COMMIT');
      return { ok: true, revision: revision + 1 };
    } catch (error) {
      rollBack(db);
      throw error;
    }
  }

  async listeners(freshSince: number): Promise<Array<{ port: number; pid: number }>> {
    this.#db.prepare('DELETE FROM site_listeners WHERE seen_at < ?').run(freshSince);
    return (this.#db.prepare('SELECT port, pid FROM site_listeners').all() as Row[]).map((row) => ({ port: Number(row.port), pid: Number(row.pid) }));
  }

  async listen(port: number, pid: number): Promise<void> {
    this.#db.prepare('INSERT INTO site_listeners (port, pid, seen_at) VALUES (?, ?, ?) ON CONFLICT (port) DO UPDATE SET pid = excluded.pid, seen_at = excluded.seen_at').run(port, pid, this.now());
  }

  async unlisten(port: number): Promise<void> {
    this.#db.prepare('DELETE FROM site_listeners WHERE port = ?').run(port);
  }

  close(): void {
    this.#db.close();
  }
}
