// Retention of local source snapshots and their objects (F5). Before F2 a snapshot directory was never
// removed; with copy-on-write snapshots (objects.ts) a removed snapshot frees only what no other one links.
//
// Kept (the roots), per source: the selected snapshot; every snapshot an operation of the publisher's
// state database names as its input (preview, publish, their history and rollbacks, a running one); the
// last KEEP_LAST used ones (by their latest selection, else creation); everything used in the last
// KEEP_DAYS days. Everything else is removed, then every object no snapshot links any more (link count 1).
// `tmp-*` directories of running acquisitions are not snapshots and never touched here.
//
// Runs under the state lease (the selection and the objects' interning run under it too), after every
// accepted selection, and as `foliwake source gc` (a dry run unless --apply). Each run that removes
// something is journaled in the state database (`source_gc`).
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { type SnapshotId, type SourceSite, readManifest, readSelection, sourceDir } from './snapshot-records.js';
import { withStateLease } from './snapshots.js';

export const KEEP_LAST = 3;
export const KEEP_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface GcRemoval {
  source: string;
  snapshot: string;
}

export interface GcReport {
  dryRun: boolean;
  /** Snapshots removed (or, in a dry run, that would be). */
  removed: GcRemoval[];
  /** Snapshots kept, per reason (one snapshot counts once, under its first reason). */
  kept: { selected: number; operations: number; recent: number; young: number };
  /** Objects no snapshot links any more, and their bytes. */
  objects: { removed: number; bytes: number };
}

interface Candidate {
  source: string;
  snapshot: string;
  usedAt: number;
}

const tableExists = (db: DatabaseSync, name: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** Every snapshot an operation of the publisher names in its intent's `inputs` (all states, all of history). */
export function operationSnapshots(db: DatabaseSync): Set<string> {
  const named = new Set<string>();
  if (!tableExists(db, 'operations')) return named;
  for (const row of db.prepare('SELECT intent FROM operations').all() as Array<{ intent: string }>) {
    try {
      const inputs = (JSON.parse(row.intent) as { inputs?: Record<string, { snapshot?: unknown }> }).inputs ?? {};
      for (const input of Object.values(inputs)) if (typeof input?.snapshot === 'string') named.add(input.snapshot);
    } catch {
      // An unreadable intent names nothing it could be kept for; the selection and the time rules still hold.
    }
  }
  return named;
}

/** When each snapshot was last selected (state database evidence), by `source/snapshot`. */
function lastSelected(db: DatabaseSync, siteId: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!tableExists(db, 'source_selections')) return out;
  const rows = db.prepare('SELECT source, snapshot, MAX(at) AS at FROM source_selections WHERE site = ? GROUP BY source, snapshot').all(siteId) as Array<{ source: string; snapshot: string; at: string }>;
  for (const row of rows) out.set(`${row.source}/${row.snapshot}`, Date.parse(row.at));
  return out;
}

/** The snapshots of one source, with when each was last used. */
async function snapshotsOf(site: Pick<SourceSite, 'stateDir'>, source: string, selections: Map<string, number>): Promise<Candidate[]> {
  const dir = path.join(sourceDir(site, source), 'snapshots');
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: Candidate[] = [];
  for (const snapshot of names.filter((n) => n.startsWith('ss_'))) {
    const created = await readManifest(site, source, snapshot as SnapshotId).then((m) => Date.parse(m.created_at), () => NaN);
    const at = Number.isNaN(created) ? (await stat(path.join(dir, snapshot))).mtimeMs : created;
    out.push({ source, snapshot, usedAt: Math.max(at, selections.get(`${source}/${snapshot}`) ?? 0) });
  }
  return out.sort((a, b) => b.usedAt - a.usedAt);
}

/** Which snapshots go (none of the roots holds them), and how many each rule keeps. */
export async function gcPlan(site: Pick<SourceSite, 'id' | 'stateDir'>, db: DatabaseSync, now: number, only: string | null = null): Promise<{ remove: Candidate[]; kept: GcReport['kept'] }> {
  const named = operationSnapshots(db);
  const selections = lastSelected(db, site.id);
  const sources = await readdir(path.join(site.stateDir, 'sources')).catch(() => [] as string[]);
  const kept = { selected: 0, operations: 0, recent: 0, young: 0 };
  const remove: Candidate[] = [];
  for (const source of sources.filter((s) => !s.startsWith('.') && (only === null || s === only))) {
    const selected = (await readSelection(site, source).catch(() => null))?.snapshot ?? null;
    const all = await snapshotsOf(site, source, selections);
    all.forEach((c, index) => {
      const why = c.snapshot === selected ? 'selected' : named.has(c.snapshot) ? 'operations' : index < KEEP_LAST ? 'recent' : now - c.usedAt < KEEP_DAYS * DAY_MS ? 'young' : null;
      if (why) kept[why] += 1;
      else remove.push(c);
    });
  }
  return { remove, kept };
}

/** Inode → links of the files under `dir` (the links a removal takes away from objects). */
async function linksIn(dir: string, into: Map<number, number>): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await linksIn(full, into);
    else if (entry.isFile()) {
      const { ino } = await stat(full);
      into.set(ino, (into.get(ino) ?? 0) + 1);
    }
  }
}

/** Objects left with no snapshot once `taken` links are gone: removed unless `dryRun`. */
async function sweepObjects(stateDir: string, taken: Map<number, number>, dryRun: boolean): Promise<GcReport['objects']> {
  const root = path.join(stateDir, 'objects', 'sha256');
  const out = { removed: 0, bytes: 0 };
  for (const prefix of await readdir(root).catch(() => [] as string[])) {
    for (const name of await readdir(path.join(root, prefix)).catch(() => [] as string[])) {
      const file = path.join(root, prefix, name);
      const s = await stat(file).catch(() => null);
      if (s === null || s.nlink - (taken.get(s.ino) ?? 0) > 1) continue;
      out.removed += 1;
      out.bytes += s.size;
      if (!dryRun) await rm(file, { force: true });
    }
  }
  return out;
}

/**
 * Removes the snapshots no root holds and the objects they alone linked; `db` is the state lease's. `only`:
 * one source's snapshots (after its selection), and the objects only when one of them went.
 */
export async function collectSnapshots(site: Pick<SourceSite, 'id' | 'stateDir'>, db: DatabaseSync, { dryRun, now = Date.now(), only = null }: { dryRun: boolean; now?: number; only?: string | null }): Promise<GcReport> {
  const { remove, kept } = await gcPlan(site, db, now, only);
  const taken = new Map<number, number>();
  for (const c of remove) {
    const dir = path.join(sourceDir(site, c.source), 'snapshots', c.snapshot);
    if (dryRun) await linksIn(dir, taken);
    else await rm(dir, { recursive: true, force: true });
  }
  const objects = only !== null && remove.length === 0 ? { removed: 0, bytes: 0 } : await sweepObjects(site.stateDir, taken, dryRun);
  const report: GcReport = { dryRun, removed: remove.map(({ source, snapshot }) => ({ source, snapshot })), kept, objects };
  if (!dryRun && (report.removed.length > 0 || objects.removed > 0)) journal(db, site.id, report, now);
  return report;
}

const JOURNAL = `CREATE TABLE IF NOT EXISTS source_gc (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  at TEXT NOT NULL,
  removed TEXT NOT NULL,
  objects INTEGER NOT NULL,
  bytes INTEGER NOT NULL
);`;

/** One journal row per run that removed something: which snapshots, how many objects and bytes. */
function journal(db: DatabaseSync, siteId: string, report: GcReport, now: number): void {
  db.exec(JOURNAL);
  db.prepare('INSERT INTO source_gc (site, at, removed, objects, bytes) VALUES (?, ?, ?, ?, ?)').run(siteId, new Date(now).toISOString(), JSON.stringify(report.removed), report.objects.removed, report.objects.bytes);
}

/** collectSnapshots under the site's state lease (`foliwake source gc`, and after every accepted selection). */
export function runSnapshotGc(site: Pick<SourceSite, 'id' | 'stateDir' | 'dbPath' | 'lockWaitMs'>, options: { dryRun: boolean; now?: number }): Promise<GcReport> {
  return withStateLease(site, options.dryRun ? 'sources gc (dry run)' : 'sources gc', () => new Date(options.now ?? Date.now()), (db) => collectSnapshots(site, db, options));
}
