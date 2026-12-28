// Retention of local source snapshots and their objects. With copy-on-write snapshots (objects.ts) a removed
// snapshot frees only what no other one links.
//
// Kept (the roots), per source, whether it is enabled or not: the selected snapshot; those the live pages and the
// current preview were prepared from, and those an operation that has not finished names (named-snapshots.ts); the
// last KEEP_LAST used ones (by their latest selection, else creation); everything used in the last KEEP_DAYS days.
// A finished operation of the past keeps nothing. Everything else is removed, then every object no snapshot links
// any more (link count 1). `tmp-*` directories of running acquisitions are not snapshots and never touched here.
//
// A snapshot is renamed before it is deleted: it is whole or it is gone, and a run that stops halfway leaves a
// `removing-*` directory that the next one deletes.
//
// Runs under the state lease (the selection and the objects' interning run under it too), after every
// accepted selection, and as `foliwake source gc` (a dry run unless --apply). Each run that removes
// something is journaled in the state database (`source_gc`).
import { readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { type NamedSnapshots, namedSnapshots } from './named-snapshots.js';
import { type SnapshotId, type SourceSite, readManifest, readSelection, sourceDir } from './snapshot-records.js';
import { filesUnder, groupBytes } from './snapshot-sizes.js';
import { withStateLease } from './snapshots.js';

export const KEEP_LAST = 3;
export const KEEP_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const REMOVING = 'removing-';

/** Why a snapshot is kept, in the order asked: one snapshot counts once, under its first reason. */
export const KEPT_REASONS = ['selected', 'live', 'preview', 'operations', 'recent', 'young'] as const;
export type KeptReason = (typeof KEPT_REASONS)[number];

type GcSite = Pick<SourceSite, 'id' | 'stateDir'>;

export interface GcRemoval {
  source: string;
  snapshot: string;
}

export interface GcReport {
  dryRun: boolean;
  /** Snapshots removed (or, in a dry run, that would be). */
  removed: GcRemoval[];
  /** Snapshots kept, per reason. */
  kept: Record<KeptReason, number>;
  /** Objects no snapshot links any more, and their bytes. */
  objects: { removed: number; bytes: number };
  /** Disk space, asked for by `source gc`: a file shared by several snapshots counts once, for the first reason. */
  bytes?: Record<KeptReason | 'removed', number>;
}

interface Candidate {
  source: string;
  snapshot: string;
  usedAt: number;
}

interface GcPlan {
  remove: Candidate[];
  keep: Record<KeptReason, Candidate[]>;
  /** Directories an interrupted run renamed and did not finish deleting. */
  leftovers: string[];
}

const tableExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const snapshotsDir = (site: GcSite, source: string): string => path.join(sourceDir(site, source), 'snapshots');
const folderOf = (site: GcSite, { source, snapshot }: GcRemoval): string =>
  path.join(snapshotsDir(site, source), snapshot);

/** When each snapshot was last selected (state database evidence), by `source/snapshot`. */
function lastSelected(db: DatabaseSync, siteId: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!tableExists(db, 'source_selections')) return out;
  const latest =
    'SELECT source, snapshot, MAX(at) AS at FROM source_selections WHERE site = ? GROUP BY source, snapshot';
  for (const row of db.prepare(latest).all(siteId)) {
    out.set(`${row.source}/${row.snapshot}`, Date.parse(String(row.at)));
  }
  return out;
}

/** When the snapshot was made; of one without a readable manifest, when its folder was last written. */
async function createdAt(site: GcSite, source: string, snapshot: string): Promise<number> {
  const manifest = await readManifest(site, source, snapshot as SnapshotId).catch(() => null);
  const created = manifest === null ? Number.NaN : Date.parse(manifest.created_at);
  return Number.isNaN(created) ? (await stat(folderOf(site, { source, snapshot }))).mtimeMs : created;
}

/** The snapshots of one source, the last used first. */
async function snapshotsOf(
  site: GcSite,
  source: string,
  names: readonly string[],
  selections: ReadonlyMap<string, number>,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const snapshot of names.filter((name) => name.startsWith('ss_'))) {
    const created = await createdAt(site, source, snapshot);
    out.push({ source, snapshot, usedAt: Math.max(created, selections.get(`${source}/${snapshot}`) ?? 0) });
  }
  return out.sort((a, b) => b.usedAt - a.usedAt);
}

/** The first reason that keeps the snapshot; null: none does. `index`: its place among its source's, last used first. */
function reasonFor(
  { snapshot, usedAt }: Candidate,
  { index, selected, named, now }: { index: number; selected: string | null; named: NamedSnapshots; now: number },
): KeptReason | null {
  if (snapshot === selected) return 'selected';
  if (named.live.has(snapshot)) return 'live';
  if (named.preview.has(snapshot)) return 'preview';
  if (named.unfinished.has(snapshot)) return 'operations';
  if (index < KEEP_LAST) return 'recent';
  return now - usedAt < KEEP_DAYS * DAY_MS ? 'young' : null;
}

/** Which snapshots go (none of the roots holds them), and which each rule keeps. */
async function gcPlan(site: GcSite, db: DatabaseSync, now: number, only: string | null): Promise<GcPlan> {
  const named = namedSnapshots(db);
  const selections = lastSelected(db, site.id);
  const plan: GcPlan = {
    remove: [],
    keep: { selected: [], live: [], preview: [], operations: [], recent: [], young: [] },
    leftovers: [],
  };
  const sources = await readdir(path.join(site.stateDir, 'sources')).catch(() => [] as string[]);
  for (const source of sources.filter((name) => !name.startsWith('.') && (only === null || name === only))) {
    const names = await readdir(snapshotsDir(site, source)).catch(() => [] as string[]);
    const left = names.filter((name) => name.startsWith(REMOVING));
    plan.leftovers.push(...left.map((name) => path.join(snapshotsDir(site, source), name)));
    const selected = (await readSelection(site, source).catch(() => null))?.snapshot ?? null;
    const candidates = await snapshotsOf(site, source, names, selections);
    candidates.forEach((candidate, index) => {
      const reason = reasonFor(candidate, { index, selected, named, now });
      (reason === null ? plan.remove : plan.keep[reason]).push(candidate);
    });
  }
  return plan;
}

/** Inode → links of the files under `dir` (the links a removal takes away from objects). */
async function linksIn(dir: string, into: Map<number, number>): Promise<void> {
  for await (const file of filesUnder(dir)) {
    const { ino } = await stat(file);
    into.set(ino, (into.get(ino) ?? 0) + 1);
  }
}

const objectsDir = (stateDir: string): string => path.join(stateDir, 'objects', 'sha256');

/** Objects left with no snapshot once `taken` links are gone: removed unless `dryRun`. */
async function sweepObjects(
  stateDir: string,
  taken: ReadonlyMap<number, number>,
  dryRun: boolean,
): Promise<GcReport['objects']> {
  const out = { removed: 0, bytes: 0 };
  for await (const file of filesUnder(objectsDir(stateDir))) {
    const found = await stat(file).catch(() => null);
    if (found === null || found.nlink - (taken.get(found.ino) ?? 0) > 1) continue;
    out.removed += 1;
    out.bytes += found.size;
    if (!dryRun) await rm(file, { force: true });
  }
  return out;
}

/** Out of the snapshots in one step, then deleted: a stop in between leaves no half snapshot under its name. */
async function removeSnapshot(folder: string): Promise<void> {
  const leaving = path.join(path.dirname(folder), `${REMOVING}${path.basename(folder)}`);
  await rm(leaving, { recursive: true, force: true });
  await rename(folder, leaving);
  await rm(leaving, { recursive: true, force: true });
}

async function removePlanned(site: GcSite, { remove, leftovers }: GcPlan): Promise<void> {
  for (const leftover of leftovers) await rm(leftover, { recursive: true, force: true });
  for (const candidate of remove) await removeSnapshot(folderOf(site, candidate));
}

/** The links that go with the plan, counted before anything is removed. */
async function plannedLinks(site: GcSite, { remove, leftovers }: GcPlan): Promise<Map<number, number>> {
  const taken = new Map<number, number>();
  for (const folder of [...leftovers, ...remove.map((one) => folderOf(site, one))]) await linksIn(folder, taken);
  return taken;
}

async function plannedBytes(site: GcSite, plan: GcPlan): Promise<NonNullable<GcReport['bytes']>> {
  const folders = (candidates: readonly Candidate[]) => candidates.map((one) => folderOf(site, one));
  const kept = KEPT_REASONS.map((name) => ({ name, folders: folders(plan.keep[name]) }));
  const removed = { name: 'removed', folders: [...plan.leftovers, ...folders(plan.remove)] };
  const bytes = await groupBytes([...kept, removed], objectsDir(site.stateDir));
  return bytes as NonNullable<GcReport['bytes']>;
}

function countsOf(keep: GcPlan['keep']): GcReport['kept'] {
  const counts = KEPT_REASONS.map((reason) => [reason, keep[reason].length]);
  return Object.fromEntries(counts) as GcReport['kept'];
}

export interface GcOptions {
  dryRun: boolean;
  now?: number;
  /** One source's snapshots (after its selection), and the objects only when one of them went. */
  only?: string | null;
  /** Also measure the disk space of each group: it reads the size of every file. */
  measure?: boolean;
}

/** Removes the snapshots no root holds and the objects they alone linked; `db` is the state lease's. */
export async function collectSnapshots(
  site: GcSite,
  db: DatabaseSync,
  { dryRun, now = Date.now(), only = null, measure = false }: GcOptions,
): Promise<GcReport> {
  const plan = await gcPlan(site, db, now, only);
  const bytes = measure ? { bytes: await plannedBytes(site, plan) } : {};
  const taken = dryRun ? await plannedLinks(site, plan) : new Map<number, number>();
  if (!dryRun) await removePlanned(site, plan);
  const isNothingToSweep = only !== null && plan.remove.length === 0 && plan.leftovers.length === 0;
  const report: GcReport = {
    dryRun,
    removed: plan.remove.map(({ source, snapshot }) => ({ source, snapshot })),
    kept: countsOf(plan.keep),
    objects: isNothingToSweep ? { removed: 0, bytes: 0 } : await sweepObjects(site.stateDir, taken, dryRun),
    ...bytes,
  };
  if (!dryRun && (report.removed.length > 0 || report.objects.removed > 0)) journal(db, site.id, report, now);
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
function journal(db: DatabaseSync, siteId: string, { removed, objects }: GcReport, now: number): void {
  db.exec(JOURNAL);
  const insert = 'INSERT INTO source_gc (site, at, removed, objects, bytes) VALUES (?, ?, ?, ?, ?)';
  const at = new Date(now).toISOString();
  db.prepare(insert).run(siteId, at, JSON.stringify(removed), objects.removed, objects.bytes);
}

/** collectSnapshots with its sizes, under the site's state lease (`foliwake source gc`). */
export function runSnapshotGc(
  site: Pick<SourceSite, 'id' | 'stateDir' | 'dbPath' | 'lockWaitMs'>,
  options: { dryRun: boolean; now?: number },
): Promise<GcReport> {
  const label = options.dryRun ? 'sources gc (dry run)' : 'sources gc';
  const now = () => new Date(options.now ?? Date.now());
  return withStateLease(site, label, now, (db) => collectSnapshots(site, db, { ...options, measure: true }));
}
