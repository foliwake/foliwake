// Work that a process does right now on a data folder, from the databases it writes: a copy made meanwhile could hold
// one half of it. Only the databases that a site uses now are asked: a copy that a storage reset archived keeps the
// lock and the operation of that reset for good.
import type { DatabaseSync } from 'node:sqlite';

import { integrationDbPath } from '../../integration/engine.js';
import { TERMINAL_STATES } from '../../integration/store.js';
import type { ProjectConfig } from '../../sites/config.js';
import { hasTable } from './site-facts.js';

type Row = Record<string, unknown>;

/** A long operation counts while its lease lasts: the row of a process that is gone stays until the next start. */
function longOperations(db: DatabaseSync, nowMs: number): string[] {
  if (!hasTable(db, 'core_operations')) return [];
  const sql = "SELECT id, kind, site FROM core_operations WHERE state IN ('queued', 'running') AND lease_until > ?";
  return (db.prepare(sql).all(nowMs) as Row[]).map((row) => `${row.kind} of ${row.site} (${row.id})`);
}

/**
 * The command that holds a site's state. From another container nobody can tell whether its process still lives; one
 * that is gone also blocks every publication of the site, and `operation recover --break-lock` removes it.
 */
function stateHolder(db: DatabaseSync): string[] {
  if (!hasTable(db, 'state_lock')) return [];
  const row = db.prepare('SELECT pid, host, command, acquired_at FROM state_lock WHERE id = 1').get() as
    Row | undefined;
  if (!row) return [];
  return [
    `${row.command ?? 'a command'} (pid ${row.pid} on ${row.host}, holds the site's state since ${row.acquired_at})`,
  ];
}

/** Commands of an editor integration that a worker has taken. */
function integrationCommands(db: DatabaseSync, nowMs: number): string[] {
  if (!hasTable(db, 'commands')) return [];
  const ended = [...TERMINAL_STATES].map((state) => `'${state}'`).join(', ');
  const sql = `SELECT command_id, kind FROM commands WHERE state NOT IN (${ended}) AND lease_expires_at > ?`;
  return (db.prepare(sql).all(nowMs) as Row[]).map((row) => `${row.kind} (${row.command_id})`);
}

/** `databaseOf`: a connection to the database at a path, null without one. */
export function runningWork(
  project: ProjectConfig,
  databaseOf: (file: string) => DatabaseSync | null,
  nowMs: number,
): string[] {
  return [...project.sites.values()].flatMap((site) => {
    const state = databaseOf(site.dbPath);
    const integration = databaseOf(integrationDbPath(site));
    return [
      ...(state ? [...longOperations(state, nowMs), ...stateHolder(state)] : []),
      ...(integration ? integrationCommands(integration, nowMs) : []),
    ];
  });
}
