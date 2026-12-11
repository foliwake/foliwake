// Content fingerprints of a git-markdown source with a Drive art folder (ItemDescriptor.fingerprint /
// MediaReference.fingerprint; contract §6 "Incremental sync"). Only a source with `driveImages` lists them.
// An item's fingerprint covers everything readPage and readMedia use for it in one scan: the Markdown bytes,
// its path, how many files carry its native ID, the limits, the art prefix and every image the document can
// reference (Drive listing, Git entries on the way, or art key variants). A Drive image without a
// sha256Checksum, or one that cannot be resolved, leaves the page without a fingerprint (read in every sync).
import { createHash } from 'node:crypto';

import type { OperationContext, RepositoryEntry } from 'foliwake/plugin-api';
import { artReferences, imageReferences } from 'foliwake/plugin-helpers';

import type { ArtKeys } from './art-keys.js';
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
  art: DriveImages;
  keys: ArtKeys | null;
  op: OperationContext;
};

const VERSION = 'gm-art1';

const digest = (value: unknown): string =>
  `${VERSION}:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

/** The fingerprint of the bytes readMedia returns for a Drive image (null: unknown, downloaded). */
export function mediaFingerprint(image: DriveImage): string | null {
  if (image.sha256 === null) return null;
  return `drive-sha256:${image.sha256}:${image.size ?? 'unknown'}:${image.id}`;
}

/** The Git entries of `relative` and of each folder on the way (null where there is none). */
function gitListing(byPath: Map<string, RepositoryEntry>, relative: string): unknown[] {
  const segments = relative.split('/');
  return segments.map((_, i) => {
    const entry = byPath.get(segments.slice(0, i + 1).join('/'));
    return entry ? [entry.type, entry.mode, entry.oid, entry.size, entry.lfsPointer] : null;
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

/** The fingerprint of a listed page item, or null when it cannot be given. */
export async function itemFingerprint(item: FingerprintInput, scan: FingerprintScan): Promise<string | null> {
  const { byPath, art, keys, op } = scan;
  if (item.sameId !== 1) return null;
  const images: unknown[] = [];
  for (const ref of imageReferences(item.bytes, item.path, { authoringDefault: null })) {
    if (!art.owns(ref.path)) {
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
  const { maxPageBytes, maxMediaBytes } = op.limits;
  const bytes = createHash('sha256').update(item.bytes).digest('hex');
  return digest([item.path, item.file, bytes, maxPageBytes, maxMediaBytes, art.prefix, images]);
}
