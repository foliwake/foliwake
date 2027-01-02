// Pending edits of a source (admin Pages screen, card 1; `foliwake source pending`): what the
// upstream holds now that its selected snapshot does not, by a cheap read-only check.
//
// The check lists the source exactly as a sync does (list-items.ts listSourceItems: create →
// beginScan → listItems with fingerprints, the sync's item cache, mapping-ignored items dropped)
// and compares the listing with the selected snapshot: its manifest (native ID → page ID, document,
// revision) and its acquisition record (the content fingerprints it was acquired with). It never
// reads a page or a media file, never begins an attempt, never writes the state database or a
// snapshot; nothing of its answer is stored.
//
// Per listed item:
// - both fingerprints known (`editFingerprint`, else `fingerprint`): equal → unchanged, different → `changed`;
// - otherwise both revisions known (Google-native files: Drive `version`):
//   equal → unchanged, different → `changed`. The revision of a pinned source (a commit) names the whole source:
//   a different one → `unknown`. An item with an input its revision does not cover (the plugin lists fingerprints
//   and gives none for it) → `unknown` at an equal revision too;
// - otherwise → `unknown` (known only after the fetch);
// - a document path other than the snapshot's → `changed` (moved or renamed);
// - not in the snapshot → `new`; in the snapshot but no longer listed → `removed`.
// A snapshot made from another upstream, configuration or plugin version proves nothing about an item: each one it
// holds is `unknown`, as a sync reads them all. The documents of collections and a pinned source's collection tables
// are entries of their own.
// The editor's name (`modifiedBy`) and the time (`modifiedAt`) are passed through for display only.
import { documentChanges, type KeptDocuments } from '../collections/pending-documents.js';
import { type ListedTables, tableChanges } from '../collections/pending-tables.js';
import { collectionSyncOptions } from '../collections/sync-options.js';
import type { CredentialedSite, Site } from '../sites/config-types.js';
import { dataSyncOptions } from '../sites/file-settings.js';
import { type SourceConfig, resolvePluginSource } from './config.js';
import { otherMaking } from './scope-plan.js';
import { openStateReadOnly } from './state-db.js';
import { type ListedSource, listSourceItems } from './list-items.js';
import type { ItemDescriptor } from './plugin-api.js';
import { readAcquisitionRecord } from './scoped.js';
import type { SnapshotItem, SnapshotManifest, SourceSite } from './snapshots.js';
import { findSource, isWorkingFolder, readManifest, readSelection, snapshotDir } from './snapshots.js';
import { sourceBusy } from './sync-wait.js';
import type { SyncOptions } from './coordinator.js';

export type PendingKind = 'changed' | 'new' | 'removed' | 'unknown';

export interface PendingChange {
  nativeId: string;
  /** The page of the item in the selected snapshot (null: a new item, no page yet). */
  pageId: string | null;
  /** The source document (source-relative path), else the page path, else the native ID. */
  path: string;
  kind: PendingKind;
  /** Display only (never stored). */
  modifiedAt: string | null;
  /** Display only (never stored, never logged): the editor's display name, ≤ 80 characters. */
  modifiedBy: { name: string } | null;
  /** The entry is a table or a document that collections read, not a page (absent: a page). */
  table?: true;
}

export interface PendingCounts {
  changed: number;
  new: number;
  removed: number;
  unknown: number;
}

/** The snapshot an item listing is compared with: its items and the item fingerprints it was acquired with (null: none recorded). */
export interface PendingBase {
  items: readonly Pick<SnapshotItem, 'native_id' | 'page_id' | 'path' | 'document' | 'revision'>[];
  fingerprints: Readonly<Record<string, string>> | null;
  /** The item `editFingerprint`s it was acquired with (absent: none recorded). */
  edits?: Readonly<Record<string, string>> | undefined;
  /** `immutable-revision`: an item's revision is the pinned one of the whole source (a commit). */
  consistency?: SnapshotManifest['consistency'];
  /** It was made from another upstream, configuration or plugin version: it proves nothing about an item. */
  other?: boolean;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The pending changes of a listing against a base (pure; sorted: latest edit first, then by path). */
export function pendingChanges(listed: readonly ItemDescriptor[], base: PendingBase | null): { counts: PendingCounts; changes: PendingChange[] } {
  const before = new Map((base?.items ?? []).map((item) => [item.native_id, item]));
  const changes: PendingChange[] = [];
  const shown = (item: ItemDescriptor, kind: PendingKind, was: PendingBase['items'][number] | undefined): PendingChange => ({
    nativeId: item.nativeId,
    pageId: was?.page_id ?? null,
    path: item.path ?? was?.document ?? item.title ?? item.nativeId,
    kind,
    modifiedAt: item.modifiedAt ?? null,
    modifiedBy: item.modifiedBy ?? null,
  });
  const seen = new Set<string>();
  for (const item of listed) {
    seen.add(item.nativeId);
    const was = before.get(item.nativeId);
    if (!was) {
      changes.push(shown(item, 'new', undefined));
      continue;
    }
    const kind = itemKind(item, was, base!);
    if (kind !== null) changes.push(shown(item, kind, was));
  }
  for (const was of base?.items ?? []) {
    if (seen.has(was.native_id)) continue;
    changes.push({ nativeId: was.native_id, pageId: was.page_id, path: was.document || was.path, kind: 'removed', modifiedAt: null, modifiedBy: null });
  }
  return { counts: countsOf(changes), changes: changes.sort(latestFirst) };
}

function latestFirst(a: PendingChange, b: PendingChange): number {
  return compare(b.modifiedAt ?? '', a.modifiedAt ?? '') || compare(a.path, b.path) || compare(a.nativeId, b.nativeId);
}

function countsOf(changes: readonly PendingChange[]): PendingCounts {
  const counts: PendingCounts = { changed: 0, new: 0, removed: 0, unknown: 0 };
  for (const change of changes) counts[change.kind] += 1;
  return counts;
}

/** null: unchanged. */
function itemKind(item: ItemDescriptor, was: PendingBase['items'][number], base: PendingBase): PendingKind | null {
  if (base.other) return 'unknown';
  if (item.path !== undefined && was.document !== '' && item.path !== was.document) return 'changed';
  const edit = item.editFingerprint ?? null;
  const now = edit ?? item.fingerprint ?? null;
  const recorded = (edit === null ? base.fingerprints : base.edits)?.[item.nativeId] ?? null;
  if (now !== null && recorded !== null) return now === recorded ? null : 'changed';
  if (item.revision === null || was.revision === null) return 'unknown';
  const pinned = base.consistency === 'immutable-revision';
  if (item.revision !== was.revision) return pinned ? 'unknown' : 'changed';
  const uncovered = item.fingerprint === null || (pinned && item.fingerprint !== undefined);
  return uncovered ? 'unknown' : null;
}

/** One source's pending answer (GET /api/sites/:id/pending, `foliwake source pending`). */
export interface SourcePending {
  source: string;
  /**
   * ok: checked now; busy: a sync of the source runs (CLI, another admin), not checked;
   * unavailable: the check failed (`code`, `reason`); unsupported: the source cannot be checked
   * (`code`: WORKING_FOLDER, CLI_PUSH, DISABLED, NOT_LISTABLE).
   */
  status: 'ok' | 'busy' | 'unavailable' | 'unsupported';
  code: string | null;
  reason: string | null;
  checkedAt: string;
  /** SOURCE_RATE_LIMITED: wait this long before the next check. */
  retryAfterMs: number | null;
  counts: PendingCounts;
  changes: PendingChange[];
}

const NONE: PendingCounts = Object.freeze({ changed: 0, new: 0, removed: 0, unknown: 0 });

type SnapshotBase = PendingBase & { manifest: SnapshotManifest; documents: KeptDocuments };

/** The selected snapshot of a source as a pending base (null: nothing selected yet, every listed item is new). */
export async function pendingBase(site: Pick<SourceSite, 'stateDir'>, sourceId: string): Promise<SnapshotBase | null> {
  const selection = await readSelection(site, sourceId);
  if (!selection) return null;
  const manifest = await readManifest(site, sourceId, selection.snapshot);
  const { record } = await readAcquisitionRecord(snapshotDir(site, sourceId, selection.snapshot), manifest, selection.snapshot);
  const { items, consistency } = manifest;
  const documents = { files: manifest.collection_documents ?? {}, fingerprints: record?.documents ?? {} };
  const fingerprints = record?.fingerprints?.items ?? null;
  return { items, consistency, fingerprints, edits: record?.edits, manifest, documents };
}

/** Whether a sync of the source runs now in any process (read-only; false when the database does not exist). */
export async function syncRunning(site: Pick<SourceSite, 'id' | 'dbPath'>, sourceId: string): Promise<boolean> {
  const db = await openStateReadOnly(site.dbPath).catch(() => null);
  if (!db) return false;
  try {
    return sourceBusy(db, site.id, sourceId);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

export type PendingOptions = Omit<SyncOptions, 'hooks' | 'currentConfigDigest' | 'reservations' | 'scope'> & {
  scratchDir: string;
  /** Test seam: the listing (default: list-items.ts listSourceItems). */
  list?: (site: SourceSite, sourceId: string) => Promise<ListedSource>;
};

/** A site whose sources are checked, with the settings its plugins are told as in a sync. */
export type PendingSite = SourceSite & Partial<Pick<Site, 'data' | 'collections' | 'store' | 'missingCredentials'>>;

/** What a sync of the site tells its plugins and reads besides: its data files and its collections' tables. */
function siteOptions(site: PendingSite): Pick<PendingOptions, 'dataExtensions' | 'dataLimits' | 'collections'> {
  const { collections } = site.store ? collectionSyncOptions(site as CredentialedSite) : {};
  return { ...dataSyncOptions(site.data), ...(collections ? { collections } : {}) };
}

type Inputs = Pick<Extract<ListedSource, { ok: true }>, 'tables' | 'documents'>;

const OTHER_BASE =
  'the source or its settings are not the ones the selected snapshot was made with; ' +
  'the next fetch reads everything again';

const NO_DOCUMENTS: KeptDocuments = { files: {}, fingerprints: {} };
const NOT_A_PAGE = { pageId: null, modifiedAt: null, modifiedBy: null, table: true as const };

/** The waiting tables and documents of collections as entries. */
function inputEntries(listed: Inputs, base: SnapshotBase | null, other: boolean): PendingChange[] {
  const { tables, documents = new Map() } = listed;
  const compared = tables !== null && other ? { now: new Map(), complete: false } : tables;
  const now = other ? new Map([...documents.keys()].map((root) => [root, null])) : documents;
  const changed = compared === null ? [] : tableChanges(compared, base?.manifest.tables ?? {});
  return [
    ...changed.map((change) => ({ nativeId: `table:${change.path}`, ...change, ...NOT_A_PAGE })),
    ...documentChanges(now, base?.documents ?? NO_DOCUMENTS).map((change) => ({
      nativeId: `document:${change.path}`,
      ...change,
      ...NOT_A_PAGE,
    })),
  ];
}

/** Whether the snapshot was made from another upstream, configuration or plugin version than the source has now. */
function madeOtherwise(
  { manifest }: SnapshotBase,
  binding: string | null,
  source: SourceConfig,
  registry: PendingOptions['registry'],
): boolean {
  if (manifest.binding !== binding) return true;
  const resolved = resolvePluginSource(source, registry);
  return !resolved.ok || otherMaking(manifest, source, resolved, source.configDigest) !== null;
}

/** The pending edits of one source. Never throws for a source problem (status `unavailable`). */
export async function sourcePending(
  site: PendingSite,
  sourceId: string,
  options: PendingOptions,
): Promise<SourcePending> {
  const source = findSource(site, sourceId);
  const now = (options.now ?? (() => new Date()))().toISOString();
  const answer = (status: SourcePending['status'], code: string | null, reason: string | null, extra: Partial<SourcePending> = {}): SourcePending => ({ source: source.id, status, code, reason, checkedAt: now, retryAfterMs: null, counts: { ...NONE }, changes: [], ...extra });
  if (!source.enabled) return answer('unsupported', 'DISABLED', 'the source is disabled');
  if (isWorkingFolder(source)) return answer('unsupported', 'WORKING_FOLDER', 'a local folder is read when the preview is prepared');
  if (source.plugin === 'cli-push') return answer('unsupported', 'CLI_PUSH', 'pages arrive when `foliwake preview` runs in the project folder');
  if (await syncRunning(site, source.id)) return answer('busy', 'SOURCE_SYNC_BUSY', 'a sync of this source is running');
  const listing = { ...siteOptions(site), ...options };
  const listed = await (options.list ?? ((s, id) => listSourceItems(s, id, listing)))(site, source.id);
  if (!listed.ok) return answer('unavailable', listed.code, listed.message, { retryAfterMs: listed.retryAfterMs });
  let base: SnapshotBase | null;
  try {
    base = await pendingBase(site, source.id);
  } catch {
    return answer('unavailable', 'SOURCE_SNAPSHOT_UNREADABLE', 'the selected snapshot cannot be read');
  }
  // A plugin that lists neither fingerprints nor revisions cannot tell a change from no change.
  if (base && base.items.length > 0 && listed.items.length > 0 && listed.items.every((i) => (i.fingerprint ?? null) === null && i.revision === null)) {
    return answer('unsupported', 'NOT_LISTABLE', 'this source lists no revisions or checksums; a fetch reads it whole');
  }
  const other = base !== null && madeOtherwise(base, listed.binding, source, options.registry);
  const pages = pendingChanges(listed.items, base && { ...base, other });
  const changes = [...pages.changes, ...inputEntries(listed, base, other)].sort(latestFirst);
  const [code, reason] = other ? ['SCOPED_BASELINE_INCOMPATIBLE', OTHER_BASE] : [null, null];
  return answer('ok', code, reason, { counts: countsOf(changes), changes });
}
