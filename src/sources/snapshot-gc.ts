// Retention of local source snapshots and their objects. With copy-on-write snapshots (objects.ts) a removed
// snapshot frees only what no other one links.
//
// Kept, per source, whether it is enabled or not: the selected snapshot; those an operation that has not finished may
// need; those the newest preview was built from (snapshot-uses.ts); the last `keepLast` used ones; everything used in
// the last `keepDays` days (the site setting `snapshots`, snapshot-retention.ts). Being behind a page that is live is
// no reason. Everything else is removed, then every object no snapshot links any more (link count 1). When any of
// this cannot be read, nothing is removed. `tmp-*` directories of running acquisitions are never touched here.
//
// A snapshot is renamed before it is deleted: it is whole or it is gone, and a run that stops halfway leaves a
// `removing-*` directory that the next one deletes.
//
// The files of a source taken out of the site for good go by rules of their own (retired-cleanup.ts), in the same
// runs: also in the one after a sync of another source, because no sync of its own follows.
//
// Runs under the state lease (the selection and the objects' interning run under it too), after every sync that
// selected another snapshot, and as `foliwake source gc` (a dry run unless --apply). Each run that removes
// something is journaled in the state database (`source_gc`).
import { rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { count, phase } from '../observability/timings.js';
import type { RetiredSource } from './identity-schema.js';
import { readRetiredSources } from './identity-read.js';
import { mayBeCleaned } from './retired-cleanup.js';
import { type SnapshotId, type SourceSite, readManifest, readSelection, sourceDir } from './snapshot-records.js';
import { FOREVER, type SnapshotRetention, type SnapshotSetting, retentionOf } from './snapshot-retention.js';
import { entriesOf, fileKey, filesUnder, groupBytes } from './snapshot-sizes.js';
import { type OperationUses, type SelectedUse, operationUses, selectedUses } from './snapshot-uses.js';
import { withStateLease } from './snapshots.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const REMOVING = 'removing-';

/** Why a snapshot is kept, in the order asked: one snapshot counts once, under its first reason. */
export const KEPT_REASONS = ['selected', 'operations', 'preview', 'retired', 'recent', 'young'] as const;
export type KeptReason = (typeof KEPT_REASONS)[number];

type GcSite = Pick<SourceSite, 'id' | 'stateDir' | 'snapshots' | 'configFile'>;

export interface GcRemoval {
  source: string;
  snapshot: string;
}

export interface GcReport {
  dryRun: boolean;
  /** The setting in force. */
  retention: SnapshotRetention;
  /** Snapshots removed (or, in a dry run, that would be). */
  removed: GcRemoval[];
  /** Snapshots kept, per reason. */
  kept: Record<KeptReason, number>;
  /** Sources left as they are: the state database does not know their current selection. */
  skipped: string[];
  /** Objects no snapshot links any more, and their bytes. */
  objects: { removed: number; bytes: number };
  /** Disk space, asked for by `source gc`: a file shared by several snapshots counts once, for the first reason. */
  bytes?: Record<KeptReason | 'removed', number>;
}

interface Candidate {
  source: string;
  snapshot: string;
  /** The sequence of its last selection; 0: it never was the selected one. */
  sequence: number;
  /** Until when it was selected or named by an operation; of one that never was, when it was made. */
  usedAt: number;
}

interface GcPlan {
  retention: SnapshotRetention;
  remove: Candidate[];
  keep: Record<KeptReason, Candidate[]>;
  skipped: string[];
  /** Directories an interrupted run renamed and did not finish deleting. */
  leftovers: string[];
  /** Sources taken out for good of which nothing is held any more: their whole folder goes. */
  emptied: string[];
}

/** What the rules ask about the snapshots of one source. */
interface Rules {
  selected: string | null;
  uses: OperationUses;
  retention: SnapshotRetention;
  now: number;
  /** The source was taken out for good; null: it was not. */
  retired: RetiredSource | null;
}

const snapshotsDir = (site: GcSite, source: string): string => path.join(sourceDir(site, source), 'snapshots');
const folderOf = (site: GcSite, { source, snapshot }: GcRemoval): string =>
  path.join(snapshotsDir(site, source), snapshot);

/** When the snapshot was made; of one whose manifest is missing or damaged, when its folder was last written. */
async function createdAt(site: GcSite, source: string, snapshot: string): Promise<number> {
  const written = (await stat(folderOf(site, { source, snapshot }))).mtimeMs;
  const manifest = await readManifest(site, source, snapshot as SnapshotId).catch(() => null);
  const created = manifest === null ? Number.NaN : Date.parse(manifest.created_at);
  return Number.isNaN(created) ? written : created;
}

/** The last selected first, by sequence and not by the clock; those that never were selected come after them. */
const byUse = (a: Candidate, b: Candidate): number => b.sequence - a.sequence || b.usedAt - a.usedAt;

/** The snapshots of one source, in the order of their use. */
async function snapshotsOf(
  site: GcSite,
  source: string,
  names: readonly string[],
  selections: ReadonlyMap<string, SelectedUse>,
  operations: OperationUses,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const snapshot of names.filter((name) => name.startsWith('ss_'))) {
    const created = await createdAt(site, source, snapshot);
    const { sequence, until } = selections.get(snapshot) ?? { sequence: 0, until: 0 };
    const usedAt = Math.max(created, until, operations.usedAt.get(snapshot) ?? 0);
    out.push({ source, snapshot, sequence, usedAt });
  }
  return out.sort(byUse);
}

/** The first reason that keeps the snapshot; null: none does. `index`: its place in the order of use. */
function reasonFor({ snapshot, usedAt }: Candidate, index: number, rules: Rules): KeptReason | null {
  const { selected, uses, now, retired } = rules;
  const { keepDays, keepLast } = rules.retention;
  if (snapshot === selected) return 'selected';
  if (uses.unfinished.has(snapshot)) return 'operations';
  if (uses.preview.has(snapshot)) return 'preview';
  if (retired) return mayBeCleaned(retired, now) ? null : 'retired';
  if (index < keepLast.value) return 'recent';
  return keepDays.value === FOREVER || now - usedAt < keepDays.value * DAY_MS ? 'young' : null;
}

/**
 * The setting `snapshots` as the configuration has it now: a running service or a long sync may hold an older one.
 * Throws when it cannot be read.
 */
async function currentSetting({ id, configFile, snapshots }: GcSite): Promise<SnapshotSetting | undefined> {
  if (configFile === undefined) return snapshots;
  const { chooseSite, loadProjectConfig } = await import('../sites/config.js');
  return chooseSite(await loadProjectConfig({ file: configFile }), id).snapshots;
}

type Retired = ReadonlyMap<string, RetiredSource>;

/** The sources with a folder here: all, or `only` that one and those taken out for good. */
async function sourcesOf(site: GcSite, only: string | null, retired: Retired): Promise<string[]> {
  const names = (await entriesOf(path.join(site.stateDir, 'sources'))).map(({ name }) => name);
  return names.filter((name) => !name.startsWith('.') && (only === null || name === only || retired.has(name)));
}

/** What the selections of a source taken out for good hold: nothing. */
const NO_USES: ReadonlyMap<string, SelectedUse> = new Map();

/** Which snapshots go (no rule holds them), and which each rule keeps. Throws when that cannot be told. */
async function gcPlan(site: GcSite, db: DatabaseSync, now: number, only: string | null): Promise<GcPlan> {
  const uses = operationUses(db);
  const retention = retentionOf(await currentSetting(site));
  const retired = new Map(readRetiredSources(db, site.id).map((row) => [row.source, row]));
  const keep: GcPlan['keep'] = { selected: [], operations: [], preview: [], retired: [], recent: [], young: [] };
  const plan: GcPlan = { retention, remove: [], keep, skipped: [], leftovers: [], emptied: [] };
  for (const source of await sourcesOf(site, only, retired)) {
    const current = retired.has(source) ? null : await readSelection(site, source);
    const selections = retired.has(source) ? NO_USES : selectedUses(db, site.id, source, current);
    if (selections === null) {
      plan.skipped.push(source);
      continue;
    }
    const names = (await entriesOf(snapshotsDir(site, source))).map(({ name }) => name);
    const left = names.filter((name) => name.startsWith(REMOVING));
    plan.leftovers.push(...left.map((name) => path.join(snapshotsDir(site, source), name)));
    const retirement = retired.get(source) ?? null;
    const rules: Rules = { selected: current?.snapshot ?? null, uses, retention, now, retired: retirement };
    const candidates = await snapshotsOf(site, source, names, selections, uses);
    const reasons = candidates.map((candidate, index) => reasonFor(candidate, index, rules));
    candidates.forEach((candidate, index) => {
      const reason = reasons[index];
      (reason === null ? plan.remove : keep[reason]).push(candidate);
    });
    const isHeld = reasons.some((reason) => reason !== null);
    if (retirement && !isHeld && mayBeCleaned(retirement, now)) plan.emptied.push(source);
  }
  return plan;
}

/** File → its links under `dir` (the links a removal takes away from objects). */
async function linksIn(dir: string, into: Map<string, number>): Promise<void> {
  for await (const file of filesUnder(dir)) {
    const key = fileKey(await stat(file));
    into.set(key, (into.get(key) ?? 0) + 1);
  }
}

const objectsDir = (stateDir: string): string => path.join(stateDir, 'objects', 'sha256');

/** Objects left with no snapshot once `taken` links are gone: removed unless `dryRun`. */
async function sweepObjects(
  stateDir: string,
  taken: ReadonlyMap<string, number>,
  dryRun: boolean,
): Promise<GcReport['objects']> {
  const out = { removed: 0, bytes: 0 };
  for await (const file of filesUnder(objectsDir(stateDir))) {
    const found = await stat(file).catch(() => null);
    if (found === null || found.nlink - (taken.get(fileKey(found)) ?? 0) > 1) continue;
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

async function removePlanned(site: GcSite, { remove, leftovers, emptied }: GcPlan): Promise<void> {
  for (const leftover of leftovers) await rm(leftover, { recursive: true, force: true });
  for (const candidate of remove) await removeSnapshot(folderOf(site, candidate));
  for (const source of emptied) await rm(sourceDir(site, source), { recursive: true, force: true });
}

/** Every folder that goes, each once: a source's whole folder in place of what is in it. */
function goingFolders(site: GcSite, { remove, leftovers, emptied }: GcPlan): string[] {
  const whole = emptied.map((source) => sourceDir(site, source));
  const single = [...leftovers, ...remove.map((one) => folderOf(site, one))];
  return [...whole, ...single.filter((folder) => !whole.some((dir) => folder.startsWith(dir + path.sep)))];
}

/** The links that go with the plan, counted before anything is removed. */
async function plannedLinks(site: GcSite, plan: GcPlan): Promise<Map<string, number>> {
  const taken = new Map<string, number>();
  for (const folder of goingFolders(site, plan)) await linksIn(folder, taken);
  return taken;
}

async function plannedBytes(site: GcSite, plan: GcPlan): Promise<NonNullable<GcReport['bytes']>> {
  const folders = (candidates: readonly Candidate[]) => candidates.map((one) => folderOf(site, one));
  const kept = KEPT_REASONS.map((name) => ({ name, folders: folders(plan.keep[name]) }));
  const removed = { name: 'removed', folders: goingFolders(site, plan) };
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
  /** One source's snapshots (after its selection) and retired ones', and the objects only when one of them went. */
  only?: string | null;
  /** Also measure the disk space of each group: it reads the size of every file. */
  measure?: boolean;
}

/** Removes the snapshots no rule holds and the objects they alone linked; `db` is the state lease's. */
export async function collectSnapshots(
  site: GcSite,
  db: DatabaseSync,
  { dryRun, now = Date.now(), only = null, measure = false }: GcOptions,
): Promise<GcReport> {
  const plan = await gcPlan(site, db, now, only);
  const bytes = measure ? { bytes: await plannedBytes(site, plan) } : {};
  const taken = dryRun ? await plannedLinks(site, plan) : new Map<string, number>();
  if (!dryRun) await removePlanned(site, plan);
  const isNothingToSweep = only !== null && goingFolders(site, plan).length === 0;
  const report: GcReport = {
    dryRun,
    retention: plan.retention,
    removed: plan.remove.map(({ source, snapshot }) => ({ source, snapshot })),
    kept: countsOf(plan.keep),
    skipped: plan.skipped,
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

/**
 * The cleanup of a source after another snapshot of it was selected, on the selection's own lease. It never fails the
 * selection, which is already made: a problem is logged and the next run tries again.
 */
export async function cleanAfterSelection(db: DatabaseSync, site: GcSite, source: string, now: Date): Promise<void> {
  try {
    const options = { dryRun: false, now: now.getTime(), only: source };
    const report = await phase('snapshot.gc', () => collectSnapshots(site, db, options));
    count('snapshot.gc.removed', report.removed.length);
  } catch (error) {
    const why = (error as Error).message;
    console.error(`[sync ${source}] removing old snapshots failed (the selection stands): ${why}`);
  }
}

/** collectSnapshots with its sizes, under the site's state lease (`foliwake source gc`). */
export function runSnapshotGc(
  site: GcSite & Pick<SourceSite, 'dbPath' | 'lockWaitMs'>,
  options: { dryRun: boolean; now?: number },
): Promise<GcReport> {
  const label = options.dryRun ? 'sources gc (dry run)' : 'sources gc';
  const now = () => new Date(options.now ?? Date.now());
  return withStateLease(site, label, now, (db) => collectSnapshots(site, db, { ...options, measure: true }));
}
