// What a site's state database says about it, read only: the releases that this state knows as live and preview, the
// newest operations, and what is not finished. A backup writes it into its manifest; after a restore it is compared
// with the site's bucket (compare-storage.ts).
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { COMMITTED_STATES } from '../../publish/intent-lifecycle.js';
import type { ProjectConfig, Site } from '../../sites/config.js';
import { isFileEndpoint, normalizeEndpoint } from '../../sites/storage-config.js';

export interface KnownRelease {
  release: string;
  /** Null for a release that recovery found in the bucket. */
  generation: number | null;
}

export interface KnownOperation {
  id: string;
  kind: string;
  state: string;
  startedAt: string;
}

export interface SiteState {
  /** The newest release this state knows on each channel; null: it knows none. */
  live: KnownRelease | null;
  preview: KnownRelease | null;
  /** The newest long operation (dashboard, API), and the newest one of the publisher. */
  newestOperation: KnownOperation | null;
  newestPublication: KnownOperation | null;
  /** Long operations without an end, also those whose process is gone: the next start settles them. */
  unfinished: KnownOperation[];
}

export interface SiteFacts extends SiteState {
  id: string;
  storage: { endpoint: string; bucket: string; region: string | null } | null;
  /** Whether the storage is a folder of the data folder, so that the archive holds the releases themselves. */
  isStorageInArchive: boolean;
}

export const EMPTY_STATE: SiteState = {
  live: null,
  preview: null,
  newestOperation: null,
  newestPublication: null,
  unfinished: [],
};

type Row = Record<string, unknown>;

export const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const COMMITTED = [...COMMITTED_STATES].map((state) => `'${state}'`).join(', ');

/** The committed operation with the highest generation on the channel. */
const NEWEST_COMMIT = `
  SELECT rowid AS place, json_extract(intent, '$.target.site_release') AS release,
         json_extract(intent, '$.target.generation') AS generation
  FROM operations
  WHERE state IN (${COMMITTED}) AND json_extract(intent, '$.channel') = ?
    AND json_extract(intent, '$.target.site_release') IS NOT NULL
  ORDER BY generation DESC, place DESC LIMIT 1`;

/** Live releases of another publisher, or from before a restore, that `operation recover` took note of. */
const NEWEST_RECONCILED = `
  SELECT rowid AS place, json_extract(intent, '$.reconciled_through') AS release
  FROM operations
  WHERE kind = 'recovery_purge' AND state IN (${COMMITTED}) AND json_extract(intent, '$.reconciled_through') IS NOT NULL
  ORDER BY place DESC LIMIT 1`;

function knownRelease(db: DatabaseSync, channel: 'live' | 'preview'): KnownRelease | null {
  const commit = db.prepare(NEWEST_COMMIT).get(channel) as Row | undefined;
  const reconciled = channel === 'live' ? (db.prepare(NEWEST_RECONCILED).get() as Row | undefined) : undefined;
  if (reconciled && Number(reconciled.place) > Number(commit?.place ?? 0)) {
    return { release: String(reconciled.release), generation: null };
  }
  return commit ? { release: String(commit.release), generation: Number(commit.generation) } : null;
}

const toOperation = (row: Row): KnownOperation => ({
  id: String(row.id),
  kind: String(row.kind),
  state: String(row.state),
  startedAt: String(row.at),
});

const OPERATION = 'SELECT id, kind, state, started_at AS at FROM core_operations';
const UNFINISHED = `${OPERATION} WHERE state IN ('queued', 'running', 'unknown') ORDER BY started_at, rowid`;
const PUBLICATION = 'SELECT operation_id AS id, kind, state, created_at AS at FROM operations';

function newest(db: DatabaseSync, table: string, sql: string): KnownOperation | null {
  if (!hasTable(db, table)) return null;
  const row = db.prepare(`${sql} ORDER BY at DESC, rowid DESC LIMIT 1`).get() as Row | undefined;
  return row ? toOperation(row) : null;
}

export function readSiteState(db: DatabaseSync): SiteState {
  const hasPublisher = hasTable(db, 'operations');
  const hasOperations = hasTable(db, 'core_operations');
  return {
    live: hasPublisher ? knownRelease(db, 'live') : null,
    preview: hasPublisher ? knownRelease(db, 'preview') : null,
    newestOperation: newest(db, 'core_operations', OPERATION),
    newestPublication: newest(db, 'operations', PUBLICATION),
    unfinished: hasOperations ? (db.prepare(UNFINISHED).all() as Row[]).map(toOperation) : [],
  };
}

/** Where a site is stored: addresses only, never a key or the name of its variable. */
function storageOf({ store }: Site): SiteFacts['storage'] {
  if (!store) return null;
  return { endpoint: normalizeEndpoint(store.endpoint), bucket: store.bucket, region: store.region ?? null };
}

function isBelow(folder: string, endpoint: string): boolean {
  const relative = path.relative(folder, new URL(endpoint).pathname);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** The facts of every site of the project; `databaseOf`: a connection to the database at a path, null without one. */
export function siteFacts(
  project: ProjectConfig,
  dataDir: string,
  databaseOf: (file: string) => DatabaseSync | null,
): SiteFacts[] {
  return [...project.sites.values()].map((site) => {
    const db = databaseOf(site.dbPath);
    const storage = storageOf(site);
    const isLocal = storage !== null && isFileEndpoint(storage.endpoint);
    return {
      id: site.id,
      storage,
      isStorageInArchive: isLocal && isBelow(dataDir, storage.endpoint),
      ...(db ? readSiteState(db) : EMPTY_STATE),
    };
  });
}
