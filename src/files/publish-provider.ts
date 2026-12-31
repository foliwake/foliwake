// The data provider of a preview or publication (src/publish/snapshot.ts): the same checks as the local provider,
// over the pinned copy; the link is the hashed address `/media/<sha256>.<ext>`. Each data file and companion is
// hashed in pieces, never held whole in memory: the entry keeps the pinned file's path, size and SHA-256, and the
// upload streams the file from there (src/publish/upload-files.ts). Bytes are stored as they are. A data file behind a
// pointer (file-layer §4) is looked for in the site's store (`blobs`): found, it is listed and never uploaded.
import path from 'node:path';

import { rememberEtagOf } from '@foliwake/versioned-repository/store';

import { fileDigest } from '../shared/file-digest.js';
import type { FolderNames } from '../shared/folder-names.js';
import { type DataSettings, storedExtOf } from './kinds.js';
import type { BlobLookup } from './pointed.js';
import { preparedKind } from './prepared.js';
import { type DataDescription, type DataProvider, type DescribedData, describeData } from './provider.js';

/** One file as it is stored: its SHA-256 (hex), the stored copy's extension, and the pinned file it is read from. */
export interface StoredFile {
  sha256: string;
  ext: string;
  /** The pinned file (the first one read with these bytes); null: a pointer's blob, already in the store. */
  path: string | null;
  size: number;
}

/** A described data file with its stored copy and its companions' stored copies (by companion name). */
export interface StoredData {
  file: StoredFile;
  companions: ReadonlyMap<string, StoredFile>;
  /** The file came through a pointer (file-layer §4): its blob was found in the store, nothing is uploaded. */
  pointer: boolean;
}

export interface PublishDataProvider extends DataProvider {
  /** The stored copies of a data file this provider described without a problem; undefined otherwise. */
  stored(relativePath: string): StoredData | undefined;
}

/** The address a data file is linked at in a release (any channel: the origin adds its prefix). */
export function dataMediaUrl(file: Pick<StoredFile, 'sha256' | 'ext'>): string {
  return `/media/${file.sha256}.${file.ext}`;
}

// The extension a data file is stored under, without the dot: its format's own (only true aliases fold).
function dataExtOf(relativePath: string): string {
  return storedExtOf(path.posix.extname(relativePath).toLowerCase());
}

/**
 * Every stored file of one snapshot, hashed once by path (in-flight reads shared too); files with equal bytes share
 * one pinned path, so a file or a companion that many data files or pages name is uploaded from one file.
 */
function createStoredFiles(contentRoot: string) {
  const byPath = new Map<string, Promise<StoredFile>>();
  const byHash = new Map<string, string>();

  async function read(relativePath: string, ext: string): Promise<StoredFile> {
    const pinned = path.join(contentRoot, ...relativePath.split('/'));
    const { size, sha256, etag } = await fileDigest(pinned);
    if (etag !== null) rememberEtagOf(`sha256:${sha256}`, etag); // a later check of these bytes may need no read
    const known = byHash.get(sha256) ?? pinned;
    byHash.set(sha256, known);
    return { sha256, ext, path: known, size };
  }

  return (relativePath: string, ext: string): Promise<StoredFile> => {
    const key = `${ext}:${relativePath}`;
    const known = byPath.get(key) ?? read(relativePath, ext);
    byPath.set(key, known);
    return known;
  };
}

type StoredFiles = ReturnType<typeof createStoredFiles>;

// A file hashed at another size than it was described with changed in between (the pin is private: it never should).
function sameSize(stored: StoredFile, bytes: number, name: string): StoredFile {
  if (stored.size !== bytes)
    throw new Error(`data file ${name} changed while it was read (${bytes} then ${stored.size} bytes)`);
  return stored;
}

// The stored copy of the data file itself: its pointer's blob, or the pinned file hashed.
async function storedFileOf(files: StoredFiles, described: DescribedData): Promise<StoredFile> {
  const ext = dataExtOf(described.source);
  const { pointer } = described;
  if (pointer) return { sha256: pointer.sha256, ext, path: null, size: pointer.bytes };
  return sameSize(await files(described.source, ext), described.bytes, described.source);
}

async function storedData(files: StoredFiles, described: DescribedData): Promise<StoredData> {
  const file = await storedFileOf(files, described);
  const companions = new Map<string, StoredFile>();
  for (const companion of described.companions) {
    const ext = preparedKind(companion.kind)?.ext ?? dataExtOf(companion.name);
    companions.set(companion.name, sameSize(await files(companion.name, ext), companion.bytes, companion.name));
  }
  return { file, companions, pointer: described.pointer !== undefined };
}

// A publish without the site's store cannot prove a pointer's blob: every pointer is missing there.
const NO_STORE: BlobLookup = {
  find: async () => ({ status: 'unavailable', reason: "this operation has no access to the site's store" }),
};

export function createPublishDataProvider(options: {
  contentRoot: string;
  settings: DataSettings;
  /** Where the blob of a pointer is looked for: the site's store (file-layer §4). Absent: pointers are refused. */
  blobs?: BlobLookup | undefined;
}): PublishDataProvider {
  const { contentRoot, settings } = options;
  const blobs = options.blobs ?? NO_STORE;
  const stored = new Map<string, StoredData>();
  const files = createStoredFiles(contentRoot);

  async function describe(
    relativePath: string,
    label = JSON.stringify(relativePath),
    names?: FolderNames,
  ): Promise<DataDescription> {
    const described = await describeData({ contentRoot, settings, relativePath, label, blobs, names }, '');
    if (!described.ok) return described;
    const copies = stored.get(relativePath) ?? (await storedData(files, described));
    stored.set(relativePath, copies);
    return { ...described, url: dataMediaUrl(copies.file) };
  }

  return { describe, stored: (relativePath) => stored.get(relativePath) };
}
