// Content fingerprints of google-drive-markdown items and media references
// (ItemDescriptor.fingerprint / MediaReference.fingerprint; engine contract:
// docs/contracts/content-source-plugins.md §6 "Incremental sync").

/*
 * An item's fingerprint covers everything readPage and readMedia use for it in
 * one scan: the SHA-256 of the Markdown bytes this scan read (downloaded, or
 * verified from the item cache; every scan reads them: the front-matter id is
 * the native ID), always recomputed from this scan's listing: the file's path, Drive
 * ID, size and how its name is shown, how many files carry its native ID, the
 * limits the checks use, and, for every image the document can reference (the
 * widest set: no default dialect), the listing of that path and of each folder
 * on the way (kind, Drive ID, size, Drive's sha256Checksum; or absent).
 * Images are covered by Drive's sha256Checksum, never by MD5. A referenced
 * image without a sha256Checksum leaves the page without a fingerprint (read
 * in every sync), and its own media reference without one (downloaded).
 */
import { createHash } from 'node:crypto';

import { imageReferences } from 'foliwake/plugin-helpers';

const VERSION = 'gdm-fp2';

const digest = (value: unknown) => `${VERSION}:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

export type ListedEntry = { id: string; kind: string; sha256: string | null; size: number | null };

type ListedPath = [string, string, number | null, string | null] | null;

/** The listing of `relative` and of each folder on the way, or null when an image there has no sha256Checksum. */
function listing(byPath: Map<string, ListedEntry>, relative: string) {
  const segments = relative.split('/');
  const out: ListedPath[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const entry = byPath.get(segments.slice(0, i + 1).join('/'));
    if (entry?.kind === 'image' && entry.sha256 === null) return null;
    out.push(entry ? [entry.kind, entry.id, entry.size, entry.sha256] : null);
  }
  return out;
}

type FingerprintedItem = { path: string; file: string; label: string; bytes: Uint8Array | null; problem: unknown };

/**
 * The fingerprint of a listed page item, or null when it cannot be given.
 * `sameId`: files listed with this item's native ID.
 */
export function itemFingerprint(
  item: FingerprintedItem,
  sameId: number,
  byPath: Map<string, ListedEntry>,
  limits: { maxPageBytes: number; maxMediaBytes: number },
) {
  const entry = byPath.get(item.path);
  if (item.problem || item.bytes === null || sameId !== 1 || !entry) return null;
  const images: [string, ListedPath[]][] = [];
  for (const ref of imageReferences(item.bytes, item.path, { authoringDefault: null })) {
    const listed = listing(byPath, ref.path);
    if (listed === null) return null;
    images.push([ref.path, listed]);
  }
  const bytes = createHash('sha256').update(item.bytes).digest('hex');
  return digest([
    item.path,
    item.file,
    item.label,
    entry.id,
    entry.size,
    bytes,
    limits.maxPageBytes,
    limits.maxMediaBytes,
    images,
  ]);
}

/**
 * The fingerprint of the bytes readMedia would return for an image path: Drive's sha256Checksum
 * with the file's size and Drive ID (null: unknown, the image is downloaded).
 * `readable`: the image has no problem in this scan.
 */
export function mediaFingerprint(entry: ListedEntry | undefined, readable: boolean) {
  return readable && entry && entry.sha256 !== null
    ? `sha256:${entry.sha256}:${entry.size ?? 'unknown'}:${entry.id}`
    : null;
}
