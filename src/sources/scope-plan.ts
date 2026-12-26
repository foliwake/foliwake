// Which items a sync reads, and what it may keep from the selected snapshot.
//
// Two ways into the scoped path of the coordinator:
// - requested: a caller names items (`SyncOptions.scope`, the Drupal integration). Every other
//   listed item whose revision did not move is kept; a kept item is NOT verified for publication.
// - incremental (the default of every other sync, admin and CLI): nothing is requested. An item is
//   kept only when the plugin lists the same content fingerprint for it as the base recorded
//   (ItemDescriptor.fingerprint); such an item is confirmed, i.e. verified like a read one. The revision
//   of a pinned source (a commit) names the whole source, so another commit alone reads nothing. Items
//   without a fingerprint are read. A changed page takes a media file from the base when its
//   media fingerprint is unchanged.
// - requested by fingerprint (fast preview, E1): a caller names items of a plugin without scoped
//   revisions (Drive, Docs, Git: not in SCOPED_PLUGINS). The named items are read; every other item
//   is kept exactly as in an incremental sync (same fingerprint, confirmed) or read. Nothing is deferred.
// Ineligible (no base, incompatible or unrecorded base, no fingerprints, …): every item is read,
// as a full sync, and the report says why (`scope.fallback`).
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { type Digest, digestBytes } from '../shared/canonical.js';
import type { SourceConfig, PluginSource } from './config.js';
import type { ItemDescriptor, MediaReference } from './plugin-api.js';
import { type AcquisitionFingerprints, type AcquisitionRecord, type ReadReason, type ScopeReport, type ScopeRequest, type ScopedFallbackCode, SCOPED_PLUGINS, readAcquisitionRecord, scopeProblem } from './scoped.js';
import { type Selection, type SnapshotItem, type SnapshotManifest, type SourceSite, isWorkingFolder, readManifest, snapshotDir, snapshotFilesDir } from './snapshots.js';

/** The selected snapshot captured at accept (scoped base). */
export interface Baseline {
  selection: Selection;
  manifest: SnapshotManifest;
  filesDir: string;
  /** The site's state directory (its object store, objects.ts, tells a trusted kept file). */
  stateDir: string;
}

/** Set when a scoped or incremental update is eligible. */
export interface ScopePlan {
  baseline: Baseline;
  record: AcquisitionRecord;
  /** True when items are kept by fingerprint only: an incremental sync, or a requested scope of a plugin without scoped revisions. */
  incremental: boolean;
  /** True when a caller named items: they are always read, and no page is deferred. */
  requested: boolean;
}

export interface ScopeOptions {
  scope?: ScopeRequest;
  /** false: no incremental sync, every item is read (a requested scope is unaffected). Default true. */
  incremental?: boolean;
  testSeams?: { scopedPlugins?: readonly string[] };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function emptyScopeReport(requested: string[] | null, previous: Selection | null): ScopeReport {
  return {
    mode: 'full',
    requested,
    fallback: null,
    baseline: previous ? { snapshot: previous.snapshot, sequence: previous.sequence } : null,
    listed: 0,
    read: [],
    readRequested: [],
    readNotRequested: [],
    retained: [],
    confirmed: [],
    removed: [],
    media: { downloaded: 0, reusedEvidence: 0, reusedInSync: 0, retained: 0, reusedFingerprint: 0 },
    affected: [],
  };
}

/**
 * The selection captured at accept as a baseline, and whether a requested scope or an
 * incremental sync can be merged into it. Never fails the job: an ineligible one reads every item
 * and says why. A working folder has neither (report null).
 */
export async function planScope(site: SourceSite, source: SourceConfig, resolved: Extract<PluginSource, { ok: true }>, options: ScopeOptions, previous: Selection | null, configDigest: Digest, access: string): Promise<{ baseline: Baseline | null; plan: ScopePlan | null; report: ScopeReport | null }> {
  const requestedScope = options.scope !== undefined;
  const scopedPlugin = SCOPED_PLUGINS.has(source.plugin) || (options.testSeams?.scopedPlugins ?? []).includes(source.plugin);
  // Fingerprints decide what is kept: every sync without a scope, and a scope of a plugin without scoped revisions.
  const incremental = !requestedScope || !scopedPlugin;
  if (!requestedScope && isWorkingFolder(source)) return { baseline: null, plan: null, report: null };
  let baseline: Baseline | null = null;
  if (previous) {
    try {
      baseline = { selection: previous, manifest: await readManifest(site, source.id, previous.snapshot), filesDir: snapshotFilesDir(site, source.id, previous.snapshot), stateDir: site.stateDir };
    } catch {
      baseline = null;
    }
  }
  const problem = requestedScope ? scopeProblem(options.scope) : null;
  const requested = !requestedScope ? null : problem ? [] : [...new Set(options.scope!.nativeIds)].sort(compare);
  const report = emptyScopeReport(requested, previous);
  const refuse = (code: ScopedFallbackCode, message: string): { baseline: Baseline | null; plan: null; report: ScopeReport } => {
    report.fallback = { code, message };
    return { baseline, plan: null, report };
  };
  if (!requestedScope) {
    if (options.incremental === false) return refuse('INCREMENTAL_OFF', 'incremental sync is turned off for this sync; every item is read');
  } else {
    if (problem) return refuse('SCOPED_REQUEST_INVALID', problem);
    if (isWorkingFolder(source)) return refuse('SCOPED_UNSUPPORTED', `scoped updates are not supported for a working folder; every item is read`);
  }
  if (!previous) return refuse('SCOPED_NO_BASELINE', 'the source has no selected snapshot yet; the first acquisition reads every item');
  if (!baseline) return refuse('SCOPED_BASELINE_CORRUPT', `the manifest of the selected snapshot ${previous.snapshot} cannot be read; every item is read`);
  const m = baseline.manifest;
  const registered = resolved.registered;
  const incompatible = m.plugin !== source.plugin ? 'plugin' : m.packageVersion !== registered.packageVersion ? 'packageVersion' : m.normalizationVersion !== registered.normalizationVersion ? 'normalizationVersion' : m.config_digest !== configDigest ? 'source configuration' : m.consistency !== registered.descriptor.capabilities.readMode ? 'consistency' : null;
  if (incompatible) return refuse('SCOPED_BASELINE_INCOMPATIBLE', `the selected snapshot was made with another ${incompatible}; every item is read`);
  const { record, problem: recordProblem } = await readAcquisitionRecord(snapshotDir(site, source.id, previous.snapshot), m, previous.snapshot);
  if (!record) return refuse('SCOPED_BASELINE_NO_RECORD', `${recordProblem ?? 'no acquisition record'}; every item is read (this sync records one)`);
  if (record.access !== access) return refuse('SCOPED_BASELINE_INCOMPATIBLE', 'the selected snapshot was acquired with other credentials (another account or a rotated secret); every item is read');
  if (incremental && !record.fingerprints) return refuse(requestedScope ? 'SCOPED_UNSUPPORTED' : 'INCREMENTAL_BASELINE_NO_FINGERPRINTS', 'the selected snapshot recorded no content fingerprints (acquired before incremental sync, or the plugin lists none); every item is read');
  report.mode = 'scoped';
  return { baseline, plan: { baseline, record, incremental, requested: requestedScope }, report };
}

/**
 * Whether the plan keeps items by fingerprint and their revision is the pinned one of the whole source (a commit):
 * that revision moves with every change anywhere, so only the fingerprint tells whether an item changed.
 */
const pinnedByFingerprint = (plan: ScopePlan): boolean =>
  plan.incremental && plan.baseline.manifest.consistency === 'immutable-revision';

/**
 * Why a listed item is read in a scoped or incremental update (empty: it may be kept), and whether
 * keeping it is confirmed by an unchanged content fingerprint.
 */
export function readReasons(plan: ScopePlan, item: ItemDescriptor, before: SnapshotItem | undefined, pageId: string | undefined, requested: ReadonlySet<string>): { why: ReadReason[]; confirmed: boolean } {
  const why: ReadReason[] = [];
  if (requested.has(item.nativeId)) why.push('requested');
  if (!before || before.page_id !== pageId) return { why: [...why, 'new'], confirmed: false };
  const now = item.fingerprint ?? null;
  const was = plan.record.fingerprints?.items[item.nativeId] ?? null;
  const sameContent = now !== null && now === was;
  const vouched = sameContent && pinnedByFingerprint(plan);
  if (item.revision === null || before.revision === null) why.push('revision-unknown');
  else if (item.revision !== before.revision && !vouched) why.push('revision-changed');
  // A reported document path that is not the base's: the item moved, so it is read (its mapping and page path may change).
  if (item.path !== undefined && item.path !== before.document) why.push('document-moved');
  if (now !== null && was !== null && now !== was) why.push('fingerprint-changed');
  else if (plan.incremental && (now === null || was === null)) why.push('fingerprint-unknown');
  return { why, confirmed: why.length === 0 && sameContent };
}

/** The reason an incremental plan cannot be used for this scan (null: usable). */
export function incrementalProblem(plan: ScopePlan, items: readonly ItemDescriptor[], authoringDefault: string | null): { code: ScopedFallbackCode; message: string } | null {
  if (!plan.incremental) return null;
  if (!items.some((i) => typeof i.fingerprint === 'string')) return { code: 'INCREMENTAL_NO_FINGERPRINTS', message: 'the plugin listed no content fingerprints; every item is read' };
  if ((plan.record.fingerprints?.authoring_default ?? null) !== authoringDefault) return { code: 'SCOPED_BASELINE_INCOMPATIBLE', message: "the site's default dialect changed since the selected snapshot; every item is read" };
  return null;
}

/**
 * The bytes of `target` from the base when `ref` names the same media fingerprint the base
 * recorded for that file and the file still matches its manifest digest (null: read it).
 */
export async function baselineMedia(plan: ScopePlan | null, target: string, ref: MediaReference, maxBytes: number): Promise<Uint8Array | null> {
  const fingerprint = ref.fingerprint ?? null;
  if (plan === null || fingerprint === null || plan.record.fingerprints?.media[target] !== fingerprint) return null;
  const expected = plan.baseline.manifest.files[target];
  if (expected === undefined) return null;
  const bytes = await readFile(path.join(plan.baseline.filesDir, ...target.split('/'))).catch(() => null);
  if (bytes === null || bytes.byteLength > maxBytes || digestBytes(bytes) !== expected) return null;
  return new Uint8Array(bytes);
}

/** The fingerprints a snapshot records (null: the plugin lists none, nothing to record). */
export function fingerprintsOf(items: readonly SnapshotItem[], listed: ReadonlyMap<string, ItemDescriptor>, media: ReadonlyMap<string, string>, files: Readonly<Record<string, Digest>>, authoringDefault: string | null): AcquisitionFingerprints | null {
  const byItem: Record<string, string> = {};
  for (const item of items) {
    const fingerprint = listed.get(item.native_id)?.fingerprint;
    if (typeof fingerprint === 'string') byItem[item.native_id] = fingerprint;
  }
  // A plugin that lists fingerprints but gave none this time (every page still being saved, deferral.ts) still
  // records the dialect and an empty map, so the next sync can defer to this snapshot again; a plugin that lists
  // none at all records nothing.
  if (Object.keys(byItem).length === 0 && !items.some((item) => listed.get(item.native_id)?.fingerprint === null)) return null;
  const byFile: Record<string, string> = {};
  for (const [file, fingerprint] of media) if (files[file] !== undefined) byFile[file] = fingerprint;
  return { authoring_default: authoringDefault, items: byItem, media: byFile };
}
