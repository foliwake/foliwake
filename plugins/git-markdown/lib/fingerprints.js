// Content fingerprints of a git-markdown source with a Drive art folder (ItemDescriptor.fingerprint /
// MediaReference.fingerprint; engine contract docs/contracts/content-source-plugins.md §6
// "Incremental sync"). Only a source with `driveImages` lists them: a plain Git source reads every
// page of a sync, as before.
//
// An item's fingerprint covers everything readPage and readMedia use for it in one scan: the
// SHA-256 of the Markdown bytes of the pinned commit, its path, how many files carry its native ID,
// the limits the checks use, the art prefix and, for every image the document can reference (the
// widest set: no default dialect):
// - below the prefix: the Drive file (ID, sha256Checksum, md5Checksum, size, headRevisionId) the path resolves
//   to in this scan's listing, and whether the commit also holds a file at that path;
// - elsewhere: the Git entries of the path and of each folder on the way (type, mode, blob ID,
//   size, LFS pointer), or their absence.
// - an art key (`art:<key>`): every variant it resolves to through the art manifests (Drive file ID, checksums,
//   size, revision, type), so a changed manifest entry or Drive file reads the page again.
// A Drive image without a sha256Checksum, or one that cannot be resolved, leaves the page without a
// fingerprint (read in every sync) and its media reference without one (downloaded). Drive's MD5 is
// never a fingerprint.
//
// The engine keeps an item only when its revision (the commit) is unchanged too, so a new commit
// reads every page; an unchanged Drive image is then taken from the base snapshot by its media
// fingerprint instead of being downloaded again.
import { createHash } from 'node:crypto';

import { artReferences, imageReferences } from 'foliwake/plugin-helpers';

const VERSION = 'gm-art1';

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */
/** @typedef {import('foliwake/plugin-api').RepositoryEntry} RepositoryEntry */
/** @typedef {import('./drive-images.js').DriveImage} DriveImage */
/** @typedef {ReturnType<typeof import('./drive-images.js').createDriveImages>} DriveImages */
/** @typedef {ReturnType<typeof import('./art-keys.js').createArtKeys>} ArtKeys */

/** @param {unknown} value */
const digest = (value) => `${VERSION}:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

/**
 * The fingerprint of the bytes readMedia returns for a Drive image (null: unknown, downloaded).
 * @param {DriveImage} image
 */
export function mediaFingerprint(image) {
  if (image.sha256 === null) return null;
  return `drive-sha256:${image.sha256}:${image.size ?? 'unknown'}:${image.id}`;
}

/**
 * The Git entries of `relative` and of each folder on the way (null where there is none).
 * @param {Map<string, RepositoryEntry>} byPath
 * @param {string} relative
 */
function gitListing(byPath, relative) {
  const segments = relative.split('/');
  return segments.map((_, i) => {
    const entry = byPath.get(segments.slice(0, i + 1).join('/'));
    return entry ? [entry.type, entry.mode, entry.oid, entry.size, entry.lfsPointer] : null;
  });
}

/**
 * The Drive listing of an image path, or null when it gives no fingerprint.
 * @param {DriveImages} art
 * @param {OperationContext} op
 * @param {string} handle
 */
async function driveListing(art, op, handle) {
  const found = await art.resolve(op, handle);
  if (!found.ok || found.image.sha256 === null) return null;
  const { id, sha256, md5, size, headRevision } = found.image;
  return [id, sha256, md5, size, headRevision];
}

/**
 * The variants an art key resolves to in this scan, or null when it gives no fingerprint.
 * @param {ArtKeys} keys
 * @param {OperationContext} op
 * @param {string} key
 */
async function keyListing(keys, op, key) {
  const resolved = await keys.resolve(op, key);
  if (!resolved.ok || resolved.variants.some((v) => v.image.sha256 === null)) return null;
  return resolved.variants.map(({ variant, image, extension }) => {
    const { id, sha256, md5, size, headRevision } = image;
    return [variant, id, sha256, md5, size, headRevision, extension];
  });
}

/**
 * The library file of the art keys (ID, checksums, size, revision), or null when there is none.
 * @param {ArtKeys} keys @param {OperationContext} op
 */
async function libraryListing(keys, op) {
  const library = await keys.library(op);
  return library ? [library.id, library.sha256, library.md5, library.size, library.headRevision] : null;
}

/**
 * @typedef {object} FingerprintInput
 * @property {string} path      folder-relative path of the Markdown file
 * @property {string} file      repository-relative path
 * @property {Uint8Array} bytes the Markdown bytes of the pinned commit
 * @property {number} sameId    files listed with this item's native ID
 */

/**
 * The fingerprint of a listed page item, or null when it cannot be given.
 * @param {FingerprintInput} item
 * @param {{ byPath: Map<string, RepositoryEntry>, art: DriveImages, keys: ArtKeys | null, op: OperationContext }} scan
 */
export async function itemFingerprint(item, { byPath, art, keys, op }) {
  if (item.sameId !== 1) return null;
  const images = [];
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
    const listed = await keyListing(/** @type {ArtKeys} */ (keys), op, ref.key);
    if (listed === null) return null;
    images.push([`art:${ref.key}`, 'key', listed]);
  }
  // The library file is recorded in `observed` of a page that uses keys: its identity is an input too.
  if (keys && artKeys.length > 0) images.push(['library', await libraryListing(keys, op)]);
  const { maxPageBytes, maxMediaBytes } = op.limits;
  const bytes = createHash('sha256').update(item.bytes).digest('hex');
  return digest([item.path, item.file, bytes, maxPageBytes, maxMediaBytes, art.prefix, images]);
}
