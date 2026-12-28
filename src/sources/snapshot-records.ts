// Snapshot records of one source (snapshots.ts): paths, selected.json, manifests and the selection CAS.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type Digest, canonicalJson } from '../shared/canonical.js';
import { type SourceConfig, SourceError } from './config.js';
import { LOCAL_MARKDOWN_ID } from './local-markdown/index.js';
import { type SnapshotManifest, isCount, isDigest, parseManifest } from './snapshot-manifest.js';
import type { SnapshotSetting } from './snapshot-retention.js';

/** `ss_` + 32 hex of the digest of the manifest without `created_at`. */
export type SnapshotId = `ss_${string}`;

/** selected.json of one source. */
export interface Selection {
  schema: 'source-selection/1';
  source: string;
  snapshot: SnapshotId;
  config_digest: Digest;
  sequence: number;
  selected_at: string;
  /**
   * Scoped sync: 'recorded' when the selecting sync wrote which items it read
   * (acquisition.json `read_by`) BEFORE this record. Positive evidence for the publication guard:
   * with it, a missing or incomplete acquisition record makes every item unverified (fail closed).
   * Absent only on selections written before scoped updates existed (every item read by a full sync).
   */
  reads?: 'recorded';
}

/** What the snapshot store needs of a site (a resolved Site has all of it). */
export interface SourceSite {
  id: string;
  stateDir: string;
  /** The publisher database: its state lease serializes selections with preview/publish. */
  dbPath: string;
  sources: readonly SourceConfig[];
  lockWaitMs?: number | undefined;
  /** How long its snapshots stay (snapshot-retention.ts); absent: the defaults. */
  snapshots?: SnapshotSetting;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const SNAPSHOT_ID = /^ss_[0-9a-f]{32}$/;
export const isSnapshotId = (value: unknown): value is SnapshotId =>
  typeof value === 'string' && SNAPSHOT_ID.test(value);
export const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

export function sourceDir(site: Pick<SourceSite, 'stateDir'>, sourceId: string): string {
  return path.join(site.stateDir, 'sources', sourceId);
}

export function snapshotDir(site: Pick<SourceSite, 'stateDir'>, sourceId: string, snapshot: SnapshotId): string {
  return path.join(sourceDir(site, sourceId), 'snapshots', snapshot);
}

export function snapshotFilesDir(site: Pick<SourceSite, 'stateDir'>, sourceId: string, snapshot: SnapshotId): string {
  return path.join(snapshotDir(site, sourceId, snapshot), 'files');
}

/** The source `sourceId` of the site, or SOURCE_UNKNOWN (no fallback). */
export function findSource(site: Pick<SourceSite, 'id' | 'sources'>, sourceId: string): SourceConfig {
  const source = site.sources.find((s) => s.id === sourceId);
  if (!source)
    throw new SourceError(
      'SOURCE_UNKNOWN',
      `site "${site.id}" has no source "${sourceId}"; configured: ${site.sources.map((s) => s.id).join(', ') || '(none)'}`,
    );
  return source;
}

/** True when the source is read from its folder at command start (local Markdown), not from its selected snapshot. */
export const isWorkingFolder = (source: Pick<SourceConfig, 'plugin'>): boolean => source.plugin === LOCAL_MARKDOWN_ID;

// ---------------------------------------------------------------- records

/** The selected snapshot of a source, or null before its first selection. */
export async function readSelection(site: Pick<SourceSite, 'stateDir'>, sourceId: string): Promise<Selection | null> {
  const file = path.join(sourceDir(site, sourceId), 'selected.json');
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (
    !isRecord(parsed) ||
    parsed.schema !== 'source-selection/1' ||
    parsed.source !== sourceId ||
    !isSnapshotId(parsed.snapshot) ||
    !isDigest(parsed.config_digest) ||
    !isCount(parsed.sequence) ||
    typeof parsed.selected_at !== 'string'
  ) {
    throw new Error(`${file} is not a source selection record`);
  }
  // Any value of `reads` counts as recorded (fail closed: an unknown value is never read as "legacy").
  return {
    schema: 'source-selection/1',
    source: sourceId,
    snapshot: parsed.snapshot,
    config_digest: parsed.config_digest,
    sequence: parsed.sequence,
    selected_at: parsed.selected_at,
    ...(parsed.reads !== undefined ? { reads: 'recorded' as const } : {}),
  };
}

/** manifest.json of a snapshot, shape-checked. */
export async function readManifest(
  site: Pick<SourceSite, 'stateDir'>,
  sourceId: string,
  snapshot: SnapshotId,
): Promise<SnapshotManifest> {
  const file = path.join(snapshotDir(site, sourceId, snapshot), 'manifest.json');
  const text = await readFile(file, 'utf8').catch(async (error: unknown) => {
    throw await snapshotReadError(snapshotDir(site, sourceId, snapshot), sourceId, error);
  });
  return parseManifest(JSON.parse(text), sourceId, file);
}

const isThere = (file: string): Promise<boolean> =>
  lstat(file).then(
    () => true,
    (error: unknown) => {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    },
  );

/**
 * What explains `error`, raised by a read inside the snapshot `folder`: the whole snapshot is gone (old ones are
 * removed, snapshot-gc.ts), or it lost its manifest. Any other error is returned as it is.
 */
export async function snapshotReadError(folder: string, sourceId: string, error: unknown): Promise<unknown> {
  if (errorCode(error) !== 'ENOENT') return error;
  const name = `Snapshot ${path.basename(folder)} of source "${sourceId}"`;
  const wayOut = 'Sync the source again, then update the preview.';
  if (!(await isThere(folder))) {
    const message = `${name} is not on this server any more: old snapshots are removed after a time. ${wayOut}`;
    return new SourceError('SOURCE_SNAPSHOT_GONE', message, message);
  }
  if (await isThere(path.join(folder, 'manifest.json'))) return error;
  const message = `${name} is damaged: its manifest is missing. ${wayOut}`;
  return new SourceError('SOURCE_SNAPSHOT_DAMAGED', message, message);
}

/** The manifest of the snapshot a sync replaces; null when that snapshot is gone or damaged: the sync mends it. */
export async function replacedManifest(
  site: Pick<SourceSite, 'stateDir'>,
  sourceId: string,
  { snapshot }: Pick<Selection, 'snapshot'>,
): Promise<SnapshotManifest | null> {
  return readManifest(site, sourceId, snapshot).catch((error: unknown) => {
    const lost = ['SOURCE_SNAPSHOT_GONE', 'SOURCE_SNAPSHOT_DAMAGED'];
    if (error instanceof SourceError && lost.includes(error.code)) return null;
    throw error;
  });
}

/** Writes `text` to `file` atomically (temp file in the same directory + rename). */
export async function replaceFile(file: string, text: string): Promise<void> {
  const temp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(temp, text, { flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Removes leftover `tmp-<sequence>-*` directories of attempts that are no longer running. */
export async function removeStaleTemps(
  site: Pick<SourceSite, 'stateDir'>,
  sourceId: string,
  running: ReadonlySet<number>,
): Promise<void> {
  const dir = sourceDir(site, sourceId);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  for (const name of entries) {
    const match = /^tmp-(\d+)-/.exec(name);
    if (name.startsWith('tmp-') && !(match && running.has(Number(match[1]))))
      await rm(path.join(dir, name), { recursive: true, force: true });
  }
}

export type SelectOutcome =
  | { selected: true; selection: Selection; unchanged: boolean }
  | { selected: false; reason: 'older-job' | 'config-changed'; current: Selection | null };

/** The compare-and-set preconditions of selectSnapshot(), without writing. */
export async function selectionBlocked(
  site: Pick<SourceSite, 'stateDir'>,
  sourceId: string,
  {
    configDigest,
    sequence,
    currentConfigDigest,
  }: { configDigest: Digest; sequence: number; currentConfigDigest: Digest | null },
): Promise<{ reason: 'older-job' | 'config-changed'; current: Selection | null } | null> {
  const current = await readSelection(site, sourceId);
  if (currentConfigDigest !== configDigest) return { reason: 'config-changed', current };
  if (current && current.sequence > sequence) return { reason: 'older-job', current };
  return null;
}

/**
 * Compare-and-set of selected.json; the caller holds the state lease. A job
 * whose configuration digest no longer matches the current configuration,
 * or whose sequence is older than the stored selection's, does not select.
 */
export async function selectSnapshot(
  site: Pick<SourceSite, 'stateDir'>,
  sourceId: string,
  {
    snapshot,
    configDigest,
    sequence,
    currentConfigDigest,
    readsRecorded = false,
    now = () => new Date(),
  }: {
    snapshot: SnapshotId;
    configDigest: Digest;
    sequence: number;
    currentConfigDigest: Digest | null;
    readsRecorded?: boolean;
    now?: () => Date;
  },
): Promise<SelectOutcome> {
  const blocked = await selectionBlocked(site, sourceId, { configDigest, sequence, currentConfigDigest });
  if (blocked) return { selected: false, ...blocked };
  const current = await readSelection(site, sourceId);
  const unchanged = current !== null && current.snapshot === snapshot && current.config_digest === configDigest;
  if (current !== null && unchanged && current.sequence === sequence)
    return { selected: true, selection: current, unchanged: true };
  // The same snapshot selected again keeps its selected_at but records the newer sequence,
  // so a still older job cannot replace it afterwards.
  const selection: Selection = {
    schema: 'source-selection/1',
    source: sourceId,
    snapshot,
    config_digest: configDigest,
    sequence,
    selected_at: current !== null && unchanged ? current.selected_at : now().toISOString(),
    ...(readsRecorded ? { reads: 'recorded' as const } : {}),
  };
  await mkdir(sourceDir(site, sourceId), { recursive: true });
  await replaceFile(path.join(sourceDir(site, sourceId), 'selected.json'), canonicalJson(selection));
  return { selected: true, selection, unchanged };
}
