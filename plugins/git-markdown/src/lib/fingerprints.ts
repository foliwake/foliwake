// Content fingerprints of a git-markdown source (contract §6 "Incremental sync"): an item's covers everything
// readPage and readMedia use for it in one scan (see itemFingerprint), never the commit itself. With a Drive art
// folder, a Drive image without a sha256Checksum, or one that cannot be resolved, leaves the page without one.
import { createHash } from 'node:crypto';

import type { OperationContext, RepositoryEntry } from 'foliwake/plugin-api';
import {
  artReferences,
  companionsRecordOf,
  dataReferences,
  imageReferences,
  isNarrationSidecar,
  narrationSidecarOf,
  pointerPathOf,
} from 'foliwake/plugin-helpers';

import type { ArtKeys } from './art-keys.js';
import { isPresent } from './data-files.js';
import type { DriveImage } from './drive-files.js';
import type { DriveImages } from './drive-images.js';

/** What a listed page item contributes to its fingerprint. */
export type FingerprintInput = {
  /** folder-relative path of the Markdown file */
  path: string;
  /** repository-relative path */
  file: string;
  /** the Markdown bytes of the pinned commit */
  bytes: Uint8Array;
  /** files listed with this item's native ID */
  sameId: number;
};

export type FingerprintScan = {
  byPath: Map<string, RepositoryEntry>;
  /** The Drive art folder of the scan, or null: every image comes from the commit. */
  art: DriveImages | null;
  keys: ArtKeys | null;
  op: OperationContext;
  /** SessionContext `dataExtensions`; null: the site has no data files. */
  dataExtensions: readonly string[] | null;
};

const VERSION = 'gm-art1';

const digest = (value: unknown): string =>
  `${VERSION}:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

/** The fingerprint of the bytes readMedia returns for a Drive image (null: unknown, downloaded). */
export function mediaFingerprint(image: DriveImage): string | null {
  if (image.sha256 === null) return null;
  return `drive-sha256:${image.sha256}:${image.size ?? 'unknown'}:${image.id}`;
}

/**
 * The Git entries of `relative` and of each folder on the way (null where there is none). A folder counts by its
 * type only: its tree ID also changes with files beside this one, which the page does not use.
 */
function gitListing(byPath: Map<string, RepositoryEntry>, relative: string): unknown[] {
  const segments = relative.split('/');
  return segments.map((_, i) => {
    const entry = byPath.get(segments.slice(0, i + 1).join('/'));
    if (!entry) return null;
    if (entry.type === 'tree') return [entry.type];
    return [entry.type, entry.mode, entry.oid, entry.size, entry.lfsPointer];
  });
}

/** The Drive listing of an image path, or null when it gives no fingerprint. */
async function driveListing(art: DriveImages, op: OperationContext, handle: string): Promise<unknown[] | null> {
  const found = await art.resolve(op, handle);
  if (!found.ok || found.image.sha256 === null) return null;
  const { id, sha256, md5, size, headRevision } = found.image;
  return [id, sha256, md5, size, headRevision];
}

/** The variants an art key resolves to in this scan, or null when it gives no fingerprint. */
async function keyListing(keys: ArtKeys, op: OperationContext, key: string): Promise<unknown[] | null> {
  const resolved = await keys.resolve(op, key);
  if (!resolved.ok || resolved.variants.some((v) => v.image.sha256 === null)) return null;
  return resolved.variants.map(({ variant, image, extension }) => {
    const { id, sha256, md5, size, headRevision } = image;
    return [variant, id, sha256, md5, size, headRevision, extension];
  });
}

/** The library file of the art keys (ID, checksums, size, revision), or null when there is none. */
async function libraryListing(keys: ArtKeys, op: OperationContext): Promise<unknown[] | null> {
  const library = await keys.library(op);
  return library ? [library.id, library.sha256, library.md5, library.size, library.headRevision] : null;
}

/**
 * The Git entries of the page's data files (a data file's pointer in its place when the commit has one, never the
 * real file beside it), their narration sidecars and companion records (contents by oid), or
 * null when a record exists: the companions it names are known only by reading it, so no fingerprint is given.
 * Empty without data links, so a page without them keeps its fingerprint.
 */
function dataListing(item: FingerprintInput, scan: FingerprintScan): unknown[] | null {
  const options = { dataExtensions: scan.dataExtensions, authoringDefault: null };
  const listed: unknown[] = [];
  for (const ref of dataReferences(item.bytes, item.path, options)) {
    if (scan.byPath.has(companionsRecordOf(ref.path))) return null;
    const sidecar = narrationSidecarOf(ref.path);
    const narration = isNarrationSidecar(sidecar) ? gitListing(scan.byPath, sidecar) : null;
    const pointer = pointerPathOf(ref.path);
    // The pointer stands for the file (file-layer §4), by the rule readPage offers it with.
    const offered = isPresent(scan.byPath, pointer) ? pointer : ref.path;
    listed.push([offered, gitListing(scan.byPath, offered), narration]);
  }
  return listed;
}

/**
 * The fingerprint of a listed page item, or null when it cannot be given. It covers the Markdown bytes, the
 * path, how many files carry the native ID, the limits, the art prefix (if any), every image it can reference
 * (Drive listing, Git entries on the way, or art key variants) and its data files (dataListing).
 */
export async function itemFingerprint(item: FingerprintInput, scan: FingerprintScan): Promise<string | null> {
  const { byPath, art, keys, op } = scan;
  if (item.sameId !== 1) return null;
  const images: unknown[] = [];
  for (const ref of imageReferences(item.bytes, item.path, { authoringDefault: null })) {
    if (!art?.owns(ref.path)) {
      images.push([ref.path, 'git', gitListing(byPath, ref.path)]);
      continue;
    }
    const listed = await driveListing(art, op, ref.path);
    if (listed === null) return null;
    images.push([ref.path, 'drive', listed, byPath.has(ref.path)]);
  }
  const artKeys = keys ? artReferences(item.bytes, { authoringDefault: null }) : [];
  for (const ref of artKeys) {
    const listed = await keyListing(keys as ArtKeys, op, ref.key);
    if (listed === null) return null;
    images.push([`art:${ref.key}`, 'key', listed]);
  }
  // The library file is recorded in `observed` of a page that uses keys: its identity is an input too.
  if (keys && artKeys.length > 0) images.push(['library', await libraryListing(keys, op)]);
  const data = dataListing(item, scan);
  if (data === null) return null;
  const { maxPageBytes, maxMediaBytes } = op.limits;
  const bytes = createHash('sha256').update(item.bytes).digest('hex');
  const inputs = [item.path, item.file, bytes, maxPageBytes, maxMediaBytes, art?.prefix ?? null, images];
  // Data files only when the page links some: every other page keeps the fingerprint it had.
  return digest(data.length === 0 ? inputs : [...inputs, ['data', data]]);
}
