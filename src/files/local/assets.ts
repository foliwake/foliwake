// `foliwake asset add`, `status` and `fetch` (file-layer §6.3); `asset push` is folder-assets.ts.
//   add     reads and hashes each file (never the hash cache: the pointer is durable truth), uploads it unless the
//           store has it, and only after the server said `present` writes `<file>.ptr` (and ignores the file in git);
//   status  what the store has of each pointer of a folder, whether the user's cache holds it, and whether a page
//           of the folder links it;
//   fetch   pointers → bytes into the user's cache (checked by SHA-256), optionally also beside the pointer.
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { dataReferences } from '../../sources/data-helpers.js';
import { fileDigest } from '../../shared/file-digest.js';
import { type Pointer, isPointerPath, pointedFormatOf, pointedPathOf, readPointerAt } from '../pointer.js';
import { type UploadClientOptions, uploadFile } from '../upload/client.js';
import { openBlobCache, writeHashed } from './blob-cache.js';
import { ALL_DATA_EXTENSIONS } from './folder-assets.js';
import { folderFiles } from './folder.js';
import { ignoreInGit, writePointerFile } from './pointer-files.js';
import { type BlobId, checkBlobs, downloadBlob } from './server-files.js';

/** What `asset add` did with one file. */
export interface AddedAsset {
  file: string;
  pointer: string;
  sha256: string;
  bytes: number;
  /** Bytes this upload sent (0: the store had the file). */
  sent: number;
  ignored: boolean;
}

/** A file `asset add` cannot take: not a regular file, or no data kind. */
export class AssetError extends Error {}

async function regularSize(file: string): Promise<number> {
  const found = await stat(file).catch(() => null);
  if (found === null || !found.isFile()) throw new AssetError(`${file} is not a regular file.`);
  return found.size;
}

/** Adds one file: hash, upload unless stored, then the pointer. Nothing is written when the upload fails. */
export async function addAsset(client: UploadClientOptions, file: string): Promise<AddedAsset> {
  const pointed = pointedFormatOf(file);
  if (pointed === null) throw new AssetError(`${file} is not a data file of a kind Foliwake knows.`);
  await regularSize(file);
  const { sha256, size } = await fileDigest(file);
  const ext = pointed.format.ext.slice(1);
  const uploaded = await uploadFile(client, { path: file, sha256, bytes: size, ext });
  const pointer: Pointer = { sha256, bytes: size, type: pointed.format.contentType };
  const written = await writePointerFile(file, pointer);
  const ignored = await ignoreInGit(file);
  return { file, pointer: written, sha256, bytes: size, sent: uploaded.sent, ignored };
}

/** One pointer of a folder, as `status` and `fetch` read it. */
export interface FolderPointer {
  /** The data path it stands for, folder-relative. */
  path: string;
  /** Its absolute path, without `.ptr`. */
  absolute: string;
  pointer: Pointer;
  ext: string;
}

/** Every readable pointer of the folder, and the lines of those that cannot be read. */
export async function folderPointers(root: string): Promise<{ pointers: FolderPointer[]; problems: string[] }> {
  const pointers: FolderPointer[] = [];
  const problems: string[] = [];
  for (const file of await folderFiles(root)) {
    if (!isPointerPath(file.path)) continue;
    const dataPath = pointedPathOf(file.path);
    const pointed = pointedFormatOf(dataPath);
    const parsed = await readPointerAt(file.absolute, file.size, file.path);
    if (pointed === null) problems.push(`${file.path}: stands for no data file kind`);
    else if (!parsed.ok) problems.push(`${file.path}: ${parsed.message}`);
    else {
      const absolute = pointedPathOf(file.absolute);
      pointers.push({ path: dataPath, absolute, pointer: parsed.pointer, ext: pointed.format.ext.slice(1) });
    }
  }
  return { pointers, problems };
}

const blobOf = (each: FolderPointer): BlobId => ({
  sha256: each.pointer.sha256,
  bytes: each.pointer.bytes,
  ext: each.ext,
});

/** The data paths the folder's pages link (every data kind, whatever the site allows). */
async function linkedPaths(root: string): Promise<Set<string>> {
  const linked = new Set<string>();
  for (const file of await folderFiles(root)) {
    if (!file.path.endsWith('.md')) continue;
    const markdown = await readFile(file.absolute);
    const options = { dataExtensions: ALL_DATA_EXTENSIONS };
    for (const reference of dataReferences(markdown, file.path, options)) linked.add(reference.path);
  }
  return linked;
}

/** One pointer's state for `asset status`. */
export interface PointerStatus {
  path: string;
  sha256: string;
  bytes: number;
  /** What the site's store has: present, missing, or refused with the server's code. */
  store: 'present' | 'missing' | 'refused';
  code?: string;
  /** The user's cache holds the bytes. */
  cached: boolean;
  /** No page of the folder links it. */
  unused: boolean;
}

/** The state of every pointer of the folder. Asks the server with a `check` batch: nothing is begun there. */
export async function assetStatus(client: UploadClientOptions, root: string) {
  const { pointers, problems } = await folderPointers(root);
  const answers = pointers.length === 0 ? [] : await checkBlobs(client, pointers.map(blobOf));
  const linked = await linkedPaths(root);
  const cache = openBlobCache();
  const states: PointerStatus[] = [];
  for (const [index, each] of pointers.entries()) {
    const answer = answers[index]!;
    const code = answer.status === 'refused' ? { code: answer.code } : {};
    const cached = await cache.has(each.pointer.sha256, each.pointer.bytes);
    const { sha256, bytes } = each.pointer;
    states.push({
      path: each.path,
      sha256,
      bytes,
      store: answer.status,
      ...code,
      cached,
      unused: !linked.has(each.path),
    });
  }
  return { states, problems };
}

/** What `asset fetch` did with one pointer. */
export interface FetchedAsset {
  path: string;
  /** Downloaded now, or already in the cache. */
  downloaded: boolean;
  /** Written beside the pointer (with `--beside`). */
  beside: boolean;
}

// The real file beside the pointer from the cache: written, checked by SHA-256, only when no file is there yet.
async function placeBeside(cached: string, each: FolderPointer): Promise<boolean> {
  const existing = await stat(each.absolute).catch(() => null);
  if (existing !== null) return false;
  const written = await writeHashed(createReadStream(cached), each.absolute);
  if (written.sha256 !== each.pointer.sha256) throw new AssetError(`${each.path}: the cached copy is damaged`);
  await ignoreInGit(each.absolute);
  return true;
}

/** Downloads every pointer's bytes of the folder (or of `only`) into the user's cache; `beside`: also beside it. */
export async function fetchAssets(
  client: UploadClientOptions,
  root: string,
  options: { beside: boolean; only?: string },
): Promise<{ fetched: FetchedAsset[]; problems: string[] }> {
  const { pointers, problems } = await folderPointers(root);
  const cache = openBlobCache();
  const fetched: FetchedAsset[] = [];
  for (const each of pointers) {
    if (options.only !== undefined && path.resolve(root, each.path) !== path.resolve(options.only)) continue;
    const { sha256, bytes } = each.pointer;
    const known = await cache.has(sha256, bytes);
    if (!known) await cache.put(sha256, bytes, await downloadBlob(client, blobOf(each)));
    const beside = options.beside ? await placeBeside(cache.pathOf(sha256), each) : false;
    fetched.push({ path: each.path, downloaded: !known, beside });
  }
  return { fetched, problems };
}
