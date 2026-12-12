// The data provider of a preview or publication (src/publish/snapshot.ts): the same checks as the local provider,
// over the pinned copy; the link is the hashed address `/media/<sha256>.<ext>` and the stored bytes of the file
// and its companions are kept for the entry (src/publish/entry-data.ts). Bytes are stored as they are.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { DataSettings } from './kinds.js';
import { dataLimitError } from '../publish/data-limit.js';
import { preparedKind } from './prepared.js';
import { type DataDescription, type DataProvider, type DescribedData, describeData } from './provider.js';

/** One file as it is stored: its bytes, their sha256, the stored copy's extension. */
export interface StoredFile {
  sha256: string;
  ext: string;
  bytes: Uint8Array;
}

/** A described data file with its stored copy and its companions' stored copies (by companion name). */
export interface StoredData {
  file: StoredFile;
  companions: ReadonlyMap<string, StoredFile>;
}

export interface PublishDataProvider extends DataProvider {
  /** The stored copies of a data file this provider described without a problem; undefined otherwise. */
  stored(relativePath: string): StoredData | undefined;
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The address a data file is linked at in a release (any channel: the origin adds its prefix). */
export function dataMediaUrl(file: Pick<StoredFile, 'sha256' | 'ext'>): string {
  return `/media/${file.sha256}.${file.ext}`;
}

// The data file's own extension, lowercase, without the dot.
function dataExtOf(relativePath: string): string {
  return path.posix.extname(relativePath).slice(1).toLowerCase();
}

/**
 * Every stored file of one snapshot, read once: by path (in-flight reads shared too) and by bytes, so a file or a
 * companion that many data files or pages name is held in memory once, however often it is named.
 */
function createStoredFiles(contentRoot: string, maxReleaseBytes: number) {
  const byPath = new Map<string, Promise<StoredFile>>();
  const byHash = new Map<string, Uint8Array>();
  let held = 0;

  async function read(relativePath: string, ext: string): Promise<StoredFile> {
    const fresh = await readFile(path.join(contentRoot, ...relativePath.split('/')));
    const sha256 = sha256Hex(fresh);
    const known = byHash.get(sha256);
    if (known) return { sha256, ext, bytes: known };
    held += fresh.byteLength;
    // The pages being prepared alone are over the release limit: refused before more bytes are read (the
    // composed release, live pages included, is checked again later, src/publish/data-limit.ts).
    if (held > maxReleaseBytes) throw dataLimitError(held, maxReleaseBytes);
    byHash.set(sha256, fresh);
    return { sha256, ext, bytes: fresh };
  }

  return (relativePath: string, ext: string): Promise<StoredFile> => {
    const key = `${ext}:${relativePath}`;
    const known = byPath.get(key) ?? read(relativePath, ext);
    byPath.set(key, known);
    return known;
  };
}

type StoredFiles = ReturnType<typeof createStoredFiles>;

async function storedData(files: StoredFiles, described: DescribedData): Promise<StoredData> {
  const file = await files(described.source, dataExtOf(described.source));
  const companions = new Map<string, StoredFile>();
  for (const companion of described.companions) {
    const ext = preparedKind(companion.kind)?.ext ?? dataExtOf(companion.name);
    companions.set(companion.name, await files(companion.name, ext));
  }
  return { file, companions };
}

export function createPublishDataProvider(options: {
  contentRoot: string;
  settings: DataSettings;
}): PublishDataProvider {
  const { contentRoot, settings } = options;
  const stored = new Map<string, StoredData>();
  const files = createStoredFiles(contentRoot, settings.maxReleaseBytes);

  async function describe(relativePath: string, label = JSON.stringify(relativePath)): Promise<DataDescription> {
    const described = await describeData({ contentRoot, settings, relativePath, label }, '');
    if (!described.ok) return described;
    const copies = stored.get(relativePath) ?? (await storedData(files, described));
    stored.set(relativePath, copies);
    return { ...described, url: dataMediaUrl(copies.file) };
  }

  return { describe, stored: (relativePath) => stored.get(relativePath) };
}
