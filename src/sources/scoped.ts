// Scoped source updates.
//
// A scoped update runs the SAME complete discovery as a full sync, reads only
// a read set (requested items, new items, items whose listed revision moved,
// and retained pages that link to a path that changed), and retains every
// other listed item byte for byte from the verified selected snapshot. The
// coordinator owns the job; this module holds the pure parts: eligibility,
// the per-snapshot acquisition record (sidecar), link extraction for the
// path closure, caller-attested media evidence, and the scope report shape.
//
// A retained item is retained BY SCOPE: it was not requested and was not
// re-read in this attempt. It keeps the baseline's revision, `observed` and
// locations exactly; the scope report lists it as retained. A revision is a
// reason to READ, never a proof that something is unchanged.
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Definition, Link, Root, RootContent } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import { checkLinkUrl } from '../content/urls.js';
import { type Digest, canonicalJson } from '../shared/canonical.js';
import type { SourceDiagnostic } from './plugin-api.js';
import { imageReferences } from './plugin-helpers.js';
import type { SnapshotId, SnapshotManifest } from './snapshots.js';

/** Plugins whose scoped updates keep unrequested items by revision. Others (Drive, Docs, Git) keep them by content fingerprint (scope-plan.ts); without fingerprints: full read. */
export const SCOPED_PLUGINS: ReadonlySet<string> = new Set(['drupal']);
export const MAX_SCOPED_TARGETS = 50;
/** Rounds of the path closure (retained pages linking to a changed path) before every remaining item is read. */
export const MAX_CLOSURE_ROUNDS = 3;
export const ACQUISITION_RECORD = 'acquisition.json';
export const ACQUISITION_SCHEMA = 'source-snapshot-acquisition/1';

export type ScopedFallbackCode =
  | 'SCOPED_REQUEST_INVALID'
  | 'SCOPED_UNSUPPORTED'
  | 'SCOPED_NO_BASELINE'
  | 'SCOPED_BASELINE_INCOMPATIBLE'
  | 'SCOPED_BASELINE_NO_RECORD'
  | 'SCOPED_BASELINE_CORRUPT'
  | 'SCOPED_CLOSURE_UNBOUNDED'
  /** Incremental sync (no scope requested): the plugin listed no content fingerprints. */
  | 'INCREMENTAL_NO_FINGERPRINTS'
  /** Incremental sync: the selected snapshot recorded no fingerprints (acquired before incremental sync, or by a full read of a plugin without them). */
  | 'INCREMENTAL_BASELINE_NO_FINGERPRINTS'
  /** Incremental sync was turned off for this job (`incremental: false`, `foliwake source sync --full`). */
  | 'INCREMENTAL_OFF';

export type ReadReason =
  | 'requested'
  | 'new'
  | 'revision-changed'
  | 'revision-unknown'
  | 'fingerprint-changed'
  | 'fingerprint-unknown'
  /** Listed with a document path (ItemDescriptor.path) other than its base document: moved or renamed. */
  | 'document-moved'
  | 'links-to-changed-path'
  | 'fallback';
export type AffectedReason = 'links-to-updated-page' | 'shared-media-changed';

/** What a sync actually scoped (SyncResult.scope). Source scope only: the preview still covers every page. */
export interface ScopeReport {
  mode: 'full' | 'scoped';
  /** The requested native IDs (null: no scope was requested; an incremental sync decides by fingerprints alone). */
  requested: string[] | null;
  /** Why a requested scope read every item (null: it did not fall back). */
  fallback: { code: ScopedFallbackCode; message: string } | null;
  baseline: { snapshot: SnapshotId; sequence: number } | null;
  /** Items of the complete discovery. */
  listed: number;
  /** Items read in this attempt, with why (full mode: every listed item, reasons ['fallback'] or none). */
  read: Array<{ nativeId: string; reasons: ReadReason[] }>;
  /** The requested items, all read in this attempt (a requested item is never retained). */
  readRequested: string[];
  /** Items read although not requested (new, revision moved, links to a changed path, fallback). */
  readNotRequested: Array<{ nativeId: string; reasons: ReadReason[] }>;
  /** Native IDs kept from the baseline, not re-read in this attempt (content as in the baseline). */
  retained: string[];
  /** Baseline items the complete discovery no longer listed (absent from the new snapshot, as in a full sync; nothing is unpublished). */
  removed: string[];
  /** retained: copied with a kept item; reusedFingerprint: a read page's file taken from the base because its media fingerprint is unchanged. */
  media: { downloaded: number; reusedEvidence: number; reusedInSync: number; retained: number; reusedFingerprint: number };
  /** Native IDs kept because their content fingerprint is unchanged (verified for publication; a subset of `retained`). */
  confirmed: string[];
  /** Retained pages touched by this update; reported only, never re-read, never selected for publication. */
  affected: Array<{ nativeId: string; pageId: string; path: string; reasons: AffectedReason[] }>;
}

export interface ScopeRequest {
  kind: 'items';
  nativeIds: string[];
}

/** Checks a requested scope; null when valid. */
export function scopeProblem(scope: unknown): string | null {
  if (scope === null || typeof scope !== 'object' || (scope as { kind?: unknown }).kind !== 'items') return 'scope must be { kind: "items", nativeIds }';
  const ids = (scope as { nativeIds?: unknown }).nativeIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_SCOPED_TARGETS) return `name 1–${MAX_SCOPED_TARGETS} native IDs`;
  if (!ids.every((id) => typeof id === 'string' && id !== '' && id.length <= 512)) return 'every native ID must be a non-empty string';
  return null;
}

// ---------------------------------------------------------------- acquisition record (sidecar)

/** Per item: the media files it contributed and its plugin diagnostics (redacted), as acquired. */
export interface AcquisitionRecord {
  schema: typeof ACQUISITION_SCHEMA;
  snapshot: SnapshotId;
  /**
   * The account the snapshot was acquired as: an HMAC (site-local key, never
   * leaves the state directory) of the plugin ID and the credential VALUES, or
   * "anonymous". config_digest covers only the credential variable names; a
   * rotated password or another user makes the baseline incompatible.
   */
  access: string;
  items: Record<string, { media: string[]; diagnostics: SourceDiagnostic[] }>;
  /**
   * Per native ID: the sequence of the latest sync attempt that READ the item and selected this
   * snapshot (written under the state lease, before selected.json). An item is verified for a new
   * publication only when this equals the current selection's sequence: a page kept from the base
   * without a new read (a scoped update) is not (SOURCE_PAGE_NOT_REREAD). Absent in records written
   * before this field existed (and in snapshots without a record): only full syncs existed then.
   */
  read_by?: Record<string, number>;
  /**
   * Incremental sync: per native ID, the sequence of the latest attempt that kept the item from its
   * base WITHOUT reading it because the plugin listed the same content fingerprint for it as the
   * base did (its upstream inputs are unchanged, attested in that attempt's own scan). Such an item
   * is verified like a read one. A kept item with a coarse revision only is never listed here.
   */
  confirmed_by?: Record<string, number>;
  /** Incremental sync: the content fingerprints this snapshot was acquired with (absent: none recorded, the next sync reads every item). */
  fingerprints?: AcquisitionFingerprints;
  /** Root → path below it → the fingerprint a collection's document was listed with (structured-content.md §5.7). */
  documents?: Record<string, Record<string, string>>;
  /** Native ID → the `editFingerprint` listed when the item was read: for the pending check, never for a sync. */
  edits?: Record<string, string>;
}

/** See AcquisitionRecord.fingerprints. */
export interface AcquisitionFingerprints {
  /** The site's default dialect the pages were read with (it decides which references are media). */
  authoring_default: string | null;
  /** Native ID → the item fingerprint listed when it was read (items listed without one are absent). */
  items: Record<string, string>;
  /** Snapshot file → the media fingerprint it was read or kept with (files without one are absent). */
  media: Record<string, string>;
}

export function acquisitionRecordText(record: AcquisitionRecord): string {
  const items: AcquisitionRecord['items'] = {};
  for (const id of Object.keys(record.items).sort()) {
    const entry = record.items[id]!;
    items[id] = { media: [...new Set(entry.media)].sort(), diagnostics: entry.diagnostics };
  }
  const sortedMap = <T>(map: Record<string, T> | undefined): Record<string, T> | undefined => (map ? Object.fromEntries(Object.keys(map).sort().map((id) => [id, map[id]!])) : undefined);
  const readBy = sortedMap(record.read_by);
  const confirmedBy = sortedMap(record.confirmed_by);
  const fp = record.fingerprints;
  const fingerprints = fp ? { authoring_default: fp.authoring_default, items: sortedMap(fp.items)!, media: sortedMap(fp.media)! } : undefined;
  const edits = record.edits ? { edits: sortedMap(record.edits)! } : {};
  return canonicalJson({ schema: ACQUISITION_SCHEMA, snapshot: record.snapshot, access: record.access, items, ...(readBy ? { read_by: readBy } : {}), ...(confirmedBy ? { confirmed_by: confirmedBy } : {}), ...(fingerprints ? { fingerprints } : {}), ...edits, ...documentsIn(record) });
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((v) => typeof v === 'string');
const SEVERITIES = new Set(['error', 'warning']);

function isDiagnostic(value: unknown): value is SourceDiagnostic {
  return isRecord(value) && typeof value.code === 'string' && typeof value.severity === 'string' && SEVERITIES.has(value.severity) && typeof value.message === 'string';
}

/**
 * The acquisition record of `manifest`'s snapshot, checked against it: every
 * item has an entry, every recorded file is in the manifest, every image a
 * document references is recorded. null: missing or not usable.
 */
/** The member `documents`, only when the source has documents of collections. */
const documentsIn = ({ documents }: Pick<AcquisitionRecord, 'documents'>) => (documents ? { documents } : {});

export async function readAcquisitionRecord(snapshotDir: string, manifest: Pick<SnapshotManifest, 'items' | 'files'>, snapshot: SnapshotId): Promise<{ record: AcquisitionRecord | null; problem: string | null }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(snapshotDir, ACQUISITION_RECORD), 'utf8'));
  } catch (error) {
    return { record: null, problem: (error as { code?: unknown }).code === 'ENOENT' ? 'the selected snapshot has no acquisition record (made before scoped updates existed)' : 'the acquisition record cannot be read' };
  }
  if (!isRecord(parsed) || parsed.schema !== ACQUISITION_SCHEMA || parsed.snapshot !== snapshot || typeof parsed.access !== 'string' || !isRecord(parsed.items)) return { record: null, problem: 'the acquisition record is malformed or names another snapshot' };
  const items: AcquisitionRecord['items'] = {};
  for (const item of manifest.items) {
    const entry = parsed.items[item.native_id];
    if (!isRecord(entry) || !Array.isArray(entry.media) || !Array.isArray(entry.diagnostics)) return { record: null, problem: `the acquisition record has no valid entry for ${item.native_id}` };
    const media = entry.media.filter((m): m is string => typeof m === 'string');
    if (media.length !== entry.media.length || media.some((m) => manifest.files[m] === undefined)) return { record: null, problem: `the acquisition record of ${item.native_id} names a file that is not in the snapshot` };
    if (!entry.diagnostics.every(isDiagnostic)) return { record: null, problem: `the acquisition record of ${item.native_id} has a malformed diagnostic` };
    items[item.native_id] = { media, diagnostics: entry.diagnostics as SourceDiagnostic[] };
  }
  if (Object.keys(parsed.items).length !== manifest.items.length) return { record: null, problem: 'the acquisition record has entries for items the snapshot does not have' };
  const sequences = (value: unknown): value is Record<string, number> => isRecord(value) && Object.values(value).every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
  if (parsed.read_by !== undefined && !sequences(parsed.read_by)) return { record: null, problem: 'the acquisition record has a malformed read_by' };
  if (parsed.confirmed_by !== undefined && !sequences(parsed.confirmed_by)) return { record: null, problem: 'the acquisition record has a malformed confirmed_by' };
  const readBy = parsed.read_by as Record<string, number> | undefined;
  const confirmedBy = parsed.confirmed_by as Record<string, number> | undefined;
  let fingerprints: AcquisitionFingerprints | undefined;
  if (parsed.fingerprints !== undefined) {
    const fp = parsed.fingerprints;
    if (!isRecord(fp) || !(fp.authoring_default === null || typeof fp.authoring_default === 'string') || !strings(fp.items) || !strings(fp.media)) return { record: null, problem: 'the acquisition record has malformed fingerprints' };
    fingerprints = { authoring_default: fp.authoring_default, items: fp.items, media: fp.media };
  }
  if (parsed.edits !== undefined && !strings(parsed.edits)) {
    return { record: null, problem: 'the acquisition record has malformed edits' };
  }
  const edits = parsed.edits === undefined ? {} : { edits: parsed.edits };
  if (parsed.documents !== undefined && !(isRecord(parsed.documents) && Object.values(parsed.documents).every(strings))) {
    return { record: null, problem: 'the acquisition record has malformed documents' };
  }
  const documents = documentsIn(parsed as Pick<AcquisitionRecord, 'documents'>);
  return { record: { schema: ACQUISITION_SCHEMA, snapshot, access: parsed.access, items, ...(readBy ? { read_by: readBy } : {}), ...(confirmedBy ? { confirmed_by: confirmedBy } : {}), ...(fingerprints ? { fingerprints } : {}), ...edits, ...documents }, problem: null };
}

/** Every local image a document references must be among the item's recorded media (null: consistent). */
export function recordCoversDocument(entry: { media: readonly string[] }, document: string, bytes: Uint8Array, authoringDefault: string | null = null): string | null {
  return recordCoversImages(entry, document, imageReferences(bytes, document, { authoringDefault }).map((ref) => ref.path));
}

/** recordCoversDocument with the document's image paths already known (imageReferences). */
export function recordCoversImages(entry: { media: readonly string[] }, document: string, images: readonly string[]): string | null {
  const recorded = new Set(entry.media);
  const missing = images.find((image) => !recorded.has(image));
  return missing ? `${document} references ${missing}, which its acquisition record does not list` : null;
}

/**
 * The access principal of a source's credentials (see AcquisitionRecord.access).
 * The key is `<stateDir>/sources/.access-key` (0600), created on first use.
 */
export async function accessPrincipal(stateDir: string, plugin: string, credentials: Readonly<Record<string, string>>): Promise<string> {
  const values = Object.entries(credentials).filter(([, v]) => v !== '').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (values.length === 0) return 'anonymous';
  const file = path.join(stateDir, 'sources', '.access-key');
  let key = await readFile(file).catch(() => null);
  if (key === null || key.byteLength !== 32) {
    await mkdir(path.dirname(file), { recursive: true });
    const fresh = randomBytes(32);
    try {
      await writeFile(file, fresh, { flag: 'wx', mode: 0o600 });
      key = fresh;
    } catch {
      key = await readFile(file); // another job created it first
    }
  }
  const mac = createHmac('sha256', key);
  mac.update(`${Buffer.byteLength(plugin)}:${plugin}`);
  for (const [name, value] of values) mac.update(`${Buffer.byteLength(name)}:${name}${Buffer.byteLength(value)}:`).update(value);
  return `ac_${mac.digest('hex').slice(0, 32)}`;
}

// ---------------------------------------------------------------- verified for publication (F1+F2)

export interface NotReread {
  source: string;
  page_id: string;
  native_id: string;
  path: string;
}

/**
 * The items of the selected snapshot that the selecting attempt did NOT read (kept from the base
 * by a scoped update): never verified for a new publication. Fail closed: a record that exists but
 * cannot be read or validated makes EVERY item unverified, and so does a missing record, or one
 * without read_by, when the selection says its reads were recorded (`reads: 'recorded'`, written
 * by every sync since scoped updates). Only a selection WITHOUT that marker (written before scoped
 * updates existed, every item read by a full sync) may lack the record: then none is listed.
 * Absence of a file or field alone is never taken as proof that a page was read.
 */
export async function notRereadItems(source: string, snapshotDir: string, manifest: Pick<SnapshotManifest, 'items' | 'files'>, selection: { snapshot: SnapshotId; sequence: number; reads?: 'recorded' }): Promise<NotReread[]> {
  const all = (): NotReread[] => manifest.items.map((i) => ({ source, page_id: i.page_id, native_id: i.native_id, path: i.path }));
  const recorded = selection.reads !== undefined;
  let exists = true;
  try {
    await readFile(path.join(snapshotDir, ACQUISITION_RECORD));
  } catch (error) {
    exists = (error as { code?: unknown }).code !== 'ENOENT';
  }
  if (!exists) return recorded ? all() : [];
  const { record } = await readAcquisitionRecord(snapshotDir, manifest, selection.snapshot);
  if (!record) return all();
  if (!record.read_by) return recorded ? all() : [];
  const verified = (id: string): boolean => record.read_by![id] === selection.sequence || record.confirmed_by?.[id] === selection.sequence;
  return manifest.items.filter((i) => !verified(i.native_id)).map((i) => ({ source, page_id: i.page_id, native_id: i.native_id, path: i.path }));
}

// ---------------------------------------------------------------- links (path closure)

const parser = unified().use(remarkParse).use(remarkFrontmatter, ['yaml']);

function walk(node: Root | RootContent, visit: (n: RootContent) => void): void {
  if ('children' in node) {
    for (const child of node.children as RootContent[]) {
      visit(child);
      walk(child, visit);
    }
  }
}

/**
 * Path-absolute link targets of a Markdown document, normalised as the
 * content pipeline does for CONTENT_LINK_UNKNOWN_PATH (inline links and
 * link definitions).
 */
export function internalLinkPaths(markdown: Uint8Array): Set<string> {
  const out = new Set<string>();
  walk(parser.parse(Buffer.from(markdown).toString('utf8')), (n) => {
    if (n.type !== 'link' && n.type !== 'definition') return;
    const checked = checkLinkUrl((n as Link | Definition).url);
    if (checked.ok && checked.pathname !== null) out.add(checked.pathname);
  });
  return out;
}

// ---------------------------------------------------------------- media evidence

const HEX = /^[0-9a-f]{64}$/;

/**
 * Caller-attested current byte digests, by source-relative snapshot path
 * (integration worker only: built from hash-on-read freshness proofs; the
 * caller binds the selected snapshot to fresh proofs afterwards). Malformed
 * entries are ignored; a path named with two different digests is dropped.
 */
export function evidenceMap(entries: ReadonlyArray<{ path: string; sha256: string }> | undefined): Map<string, Digest> {
  const out = new Map<string, Digest>();
  const conflicting = new Set<string>();
  for (const e of entries ?? []) {
    if (!isRecord(e) || typeof e.path !== 'string' || typeof e.sha256 !== 'string' || !HEX.test(e.sha256)) continue;
    const digest = `sha256:${e.sha256}` as Digest;
    const known = out.get(e.path);
    if (known !== undefined && known !== digest) conflicting.add(e.path);
    out.set(e.path, digest);
  }
  for (const p of conflicting) out.delete(p);
  return out;
}
