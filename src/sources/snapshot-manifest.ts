// manifest.json of a source snapshot: its shape and the check of what is
// read back. Moved out of snapshots.ts, which reads and writes the files.
import { isRelativeFilePath } from '@foliwake/tabular-core';
import type { DocumentSnapshot } from '../collections/document-snapshot.js';
import { type Digest } from '../shared/canonical.js';
import { type MappingRule, parseMappings, syncedDocuments } from './mappings.js';
import type { LocationMap, ObservedValues } from './plugin-api.js';
import { validateLocationMap, validateObserved } from './validate.js';

export interface SnapshotItem {
  native_id: string;
  page_id: string;
  /** Final site path. */
  path: string;
  /** Source-relative document path. */
  document: string;
  revision: string | null;
  /** Page input digest (Markdown + referenced images, paths relative to the source root). */
  digest: Digest;
  /** Generated Markdown lines → origin (as the plugin returned it). */
  locations: LocationMap;
  /** The plugin's PageResult `observed` (absent when the plugin gave none; never read by the build). */
  observed?: ObservedValues;
}

/** One name of a catalog item in a snapshot: the item's id, and the reference as the author wrote it. */
export interface SnapshotAsset {
  item: string;
  ref: string;
}

/** manifest.json of one snapshot, canonical JSON. */
export interface SnapshotManifest {
  schema: 'source-snapshot/1';
  site: string;
  source: string;
  plugin: string;
  packageVersion: string;
  normalizationVersion: string;
  config_digest: Digest;
  /**
   * The source's path mappings the snapshot was made with (src/sources/mappings.ts); absent when it has
   * none. Its pages are compiled with these, until a sync with other rules selects another snapshot.
   */
  mappings?: readonly MappingRule[];
  consistency: 'immutable-revision' | 'observed-current';
  revision: string | null;
  /** Stable identity of the connected upstream (no secrets), or null. */
  binding: string | null;
  items: SnapshotItem[];
  files: Record<string, Digest>;
  /**
   * Raw tables of collections by source path (structured-content.md §5.4), each kept at `tables/<hex>.json` beside
   * `files/`; absent when the sync read none.
   */
  tables?: Record<string, Digest>;
  /** Source root → relative Markdown paths → privately stored verified document bytes. */
  collection_documents?: DocumentSnapshot;
  /**
   * Keys of `tables` read without a revision marker (structured-content.md §5.6 fallback): identified by their
   * digest alone, their read not checked; absent when every table had one.
   */
  tables_without_revision?: string[];
  /**
   * The items of the media catalog the pages name (media-catalog.md §6.1): each reference as written → the item it
   * meant at this sync; absent when no page names one.
   */
  assets?: Record<string, SnapshotAsset>;
  /** Warnings only: a snapshot with errors is never written. */
  diagnostics: { warnings: number };
  /** Not part of the snapshot ID. */
  created_at: string;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isDigest = (value: unknown): value is Digest => typeof value === 'string' && DIGEST.test(value);
export const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function toItem(value: unknown): SnapshotItem | null {
  if (!isRecord(value)) return null;
  const { native_id, page_id, path: itemPath, document, revision, digest, locations, observed } = value;
  if (typeof native_id !== 'string' || typeof page_id !== 'string' || typeof itemPath !== 'string' || typeof document !== 'string' || !isNullableString(revision) || !isDigest(digest)) return null;
  const checked = validateLocationMap(locations);
  if (!checked.ok) return null;
  const checkedObserved = validateObserved(observed);
  if (!checkedObserved.ok) return null;
  return { native_id, page_id, path: itemPath, document, revision, digest, locations: checked.value, ...(checkedObserved.value === undefined ? {} : { observed: checkedObserved.value }) };
}

/** A map of digests (`tables`), or null when it is not one. */
function digestsOf(value: unknown): Record<string, Digest> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, Digest> = {};
  for (const [name, digest] of Object.entries(value)) {
    if (!isDigest(digest)) return null;
    out[name] = digest;
  }
  return out;
}

function collectionDocumentsOf(value: unknown): DocumentSnapshot | null {
  if (!isRecord(value)) return null;
  const out: DocumentSnapshot = Object.create(null);
  for (const [root, files] of Object.entries(value)) {
    const digests = digestsOf(files);
    if (!isRelativeFilePath(root) || !digests || !Object.keys(digests).every(isRelativeFilePath)) return null;
    out[root] = digests;
  }
  return out;
}

const ITEM_ID = /^as_[0-9a-hjkmnp-tv-z]{20}$/;

/** The map `assets`, or null when it is not one. */
function assetsOf(value: unknown): Record<string, SnapshotAsset> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, SnapshotAsset> = {};
  for (const [name, asset] of Object.entries(value)) {
    if (!isRecord(asset) || typeof asset.ref !== 'string') return null;
    if (typeof asset.item !== 'string' || !ITEM_ID.test(asset.item)) return null;
    out[name] = { item: asset.item, ref: asset.ref };
  }
  return out;
}

/** `tables_without_revision`: absent (null), or keys of `tables`; false when it is neither. */
function unmarkedOf(value: unknown, tables: Record<string, Digest> | null): string[] | null | false {
  if (value === undefined) return null;
  if (!Array.isArray(value) || tables === null) return false;
  return value.every((key) => typeof key === 'string' && Object.hasOwn(tables, key)) ? [...value] : false;
}

/** The parsed manifest.json (`file`, for the message) of a snapshot of `sourceId`, shape-checked. */
export function parseManifest(parsed: unknown, sourceId: string, file: string): SnapshotManifest {
  const malformed = (): Error => new Error(`${file} is not a source snapshot manifest`);
  if (!isRecord(parsed) || parsed.schema !== 'source-snapshot/1') throw malformed();
  const { site: siteId, source, plugin, packageVersion, normalizationVersion, config_digest, mappings, consistency, revision, binding, items, files, diagnostics, created_at } = parsed;
  const { tables } = parsed;
  if (typeof siteId !== 'string' || source !== sourceId || typeof plugin !== 'string' || typeof packageVersion !== 'string' || typeof normalizationVersion !== 'string' || !isDigest(config_digest)) throw malformed();
  if ((consistency !== 'immutable-revision' && consistency !== 'observed-current') || !isNullableString(revision) || !isNullableString(binding) || typeof created_at !== 'string') throw malformed();
  if (!Array.isArray(items) || !isRecord(files) || !isRecord(diagnostics) || !isCount(diagnostics.warnings)) throw malformed();
  const rules = mappings === undefined ? null : parseMappings(mappings);
  if (rules && !rules.ok) throw malformed();
  const fileDigests: Record<string, Digest> = {};
  for (const [name, digest] of Object.entries(files)) {
    if (!isDigest(digest)) throw malformed();
    fileDigests[name] = digest;
  }
  const tableDigests = tables === undefined ? null : digestsOf(tables);
  if (tableDigests === null && tables !== undefined) throw malformed();
  const documents = parsed.collection_documents === undefined ? null : collectionDocumentsOf(parsed.collection_documents);
  if (documents === null && parsed.collection_documents !== undefined) throw malformed();
  const unmarked = unmarkedOf(parsed.tables_without_revision, tableDigests);
  if (unmarked === false) throw malformed();
  const assets = parsed.assets === undefined ? null : assetsOf(parsed.assets);
  if (assets === null && parsed.assets !== undefined) throw malformed();
  const checkedItems: SnapshotItem[] = [];
  for (const item of items) {
    const checked = toItem(item);
    if (!checked) throw malformed();
    checkedItems.push(checked);
  }
  return {
    schema: 'source-snapshot/1',
    site: siteId,
    source: sourceId,
    plugin,
    packageVersion,
    normalizationVersion,
    config_digest,
    ...(rules?.ok ? { mappings: rules.rules.map((compiled) => compiled.rule) } : {}),
    consistency,
    revision,
    binding,
    items: checkedItems,
    files: fileDigests,
    ...(tableDigests ? { tables: tableDigests } : {}),
    ...(documents ? { collection_documents: documents } : {}),
    ...(unmarked ? { tables_without_revision: unmarked } : {}),
    ...(assets ? { assets } : {}),
    diagnostics: { warnings: diagnostics.warnings },
    created_at,
  };
}

/** The documents of a snapshot, as pageMapperOf is told of them (a document may leave `id` out). */
export const documentsOf = ({ items }: Pick<SnapshotManifest, 'items'>) =>
  syncedDocuments(items.map(({ document, page_id: pageId, locations }) => ({ document, pageId, locations })));

/** Whether a listing of content shows the file: no folder on its way and not the file itself begins with `.`. */
const isShown = (file: string): boolean => !file.split('/').some((name) => name.startsWith('.'));

/** The pages of a snapshot as a listing of its files would find them, sorted, each with the digest of its bytes. */
export function manifestPages(manifest: Pick<SnapshotManifest, 'files'>): Array<[string, Digest]> {
  const pages = Object.entries(manifest.files).filter(([file]) => file.endsWith('.md') && isShown(file));
  return pages.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
