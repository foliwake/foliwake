// `foliwake asset add`, `status` and `fetch` (file-layer §6.3); `asset push` is folder-assets.ts.
//   add     reads and hashes each file (never the hash cache: the pointer is durable truth), checks an indexed one
//           whole, uploads it unless the store has it, waits for the server's check of a large one, and only after
//           the server said `present` writes `<file>.ptr` (and ignores the file in git);
//   status  what the store has of each pointer of a folder, whether the user's cache holds it, and whether a page
//           of the folder links it;
//   fetch   pointers → bytes into the user's cache (checked by SHA-256), optionally also beside the pointer.
import { createReadStream } from 'node:fs';
import { link, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

import { dataReferences } from '../../sources/data-helpers.js';
import { fileDigest } from '../../shared/file-digest.js';
import { checkFile, isLargeStream } from '../check-format.js';
import type { FileFormat } from '../kinds.js';
import { type Pointer, isPointerPath, pointedFormatOf, pointedPathOf, readPointerFor } from '../pointer.js';
import type { UploadClientOptions } from '../upload/client-http.js';
import { uploadFile } from '../upload/client.js';
import { openBlobCache, writeHashed } from './blob-cache.js';
import { ALL_DATA_EXTENSIONS } from './folder-assets.js';
import { folderFiles, withTemporary } from './folder.js';
import { hasLineBreak, ignoreInGit, writePointerFile } from './pointer-files.js';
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
  const found = await lstat(file).catch(() => null); // a link is not followed: its pointer would stand for another file
  if (found === null || !found.isFile()) throw new AssetError(`${file} is not a regular file.`);
  return found.size;
}

// A format checked whole in pieces is checked here first, so a damaged file is refused before its bytes are sent. The
// server checks what it receives again: this check only saves the upload.
async function checkBeforeUpload(file: string, size: number, format: FileFormat): Promise<void> {
  if (format.validate !== 'stream') return;
  const checked = await checkFile(file, { size, format, label: file }, { anySize: true });
  if (checked === null) throw new AssetError(`${file} changed while it was read; run \`asset add\` again.`);
  if (!checked.ok) throw new AssetError(`${checked.code}: ${checked.message} ${checked.fix}`);
}

// A large file, whose whole check takes minutes, is hashed first: when the store has it, its check here would save
// nothing, since only the server's counts.
async function digestLarge(client: UploadClientOptions, file: string, size: number, format: FileFormat) {
  client.onStage?.('hashing');
  const digest = await fileDigest(file);
  if (digest.size !== size) throw new AssetError(`${file} changed while it was read; run \`asset add\` again.`);
  const blob = { sha256: digest.sha256, bytes: size, ext: format.ext.slice(1) };
  const [answer] = await checkBlobs(client, [blob]);
  if (answer?.status !== 'missing') return digest;
  client.onStage?.('checking-here');
  await checkBeforeUpload(file, size, format);
  return digest;
}

async function digestSmall(file: string, size: number, format: FileFormat) {
  await checkBeforeUpload(file, size, format);
  return fileDigest(file);
}

// The pointer names the bytes that were hashed before the upload: they must still be the file's.
async function refuseChanged(file: string, sha256: string, size: number): Promise<void> {
  const now = await fileDigest(file);
  if (now.sha256 === sha256 && now.size === size) return;
  throw new AssetError(`${file} changed while it was uploaded; no pointer written, run \`asset add\` again.`);
}

/**
 * Adds one file: hash, upload unless stored, then the pointer. Nothing is written when the upload fails, or when the
 * file changed meanwhile.
 */
export async function addAsset(client: UploadClientOptions, file: string): Promise<AddedAsset> {
  const pointed = pointedFormatOf(file);
  if (pointed === null) throw new AssetError(`${file} is not a data file of a kind Foliwake knows.`);
  if (hasLineBreak(file)) throw new AssetError(`${JSON.stringify(file)}: rename the file; its name has a line break.`);
  const { format } = pointed;
  const found = await regularSize(file);
  const isLarge = isLargeStream(format, found);
  const { sha256, size } = await (isLarge
    ? digestLarge(client, file, found, format)
    : digestSmall(file, found, format));
  const ext = format.ext.slice(1);
  const uploaded = await uploadFile(client, { path: file, sha256, bytes: size, ext });
  await refuseChanged(file, sha256, size);
  const pointer: Pointer = { sha256, bytes: size, type: format.contentType };
  const ignored = await ignoreInGit(file); // before the pointer: a refused .gitignore leaves no pointer
  const written = await writePointerFile(file, pointer);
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
    const read = await readPointerFor(file.absolute, dataPath, file.path);
    if (!read.ok) problems.push(`${file.path}: ${read.message}`);
    else {
      const absolute = pointedPathOf(file.absolute);
      pointers.push({ path: dataPath, absolute, pointer: read.pointer, ext: read.format.ext.slice(1) });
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
  /** What the site's store has: present, missing, refused, or stored with its whole check running or not passed. */
  store: 'present' | 'missing' | 'verifying' | 'unverified' | 'refused';
  /** The server's code: why a file is refused, or why its check ended without a verdict. */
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
    const code = 'code' in answer && answer.code !== undefined ? { code: answer.code } : {};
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

const BESIDE_DIFFERS = 'a different file is already there; it was left as it is';

// Copies the verified cached file to a temporary name beside the destination, checks its SHA-256 again, then links
// it into place: a destination that appeared meanwhile is never overwritten (link fails), and a damaged or partial
// copy is never installed.
async function installBeside(cached: string, each: FolderPointer): Promise<void> {
  await withTemporary(each.absolute, async (temporary) => {
    const written = await writeHashed(createReadStream(cached), temporary);
    if (written.sha256 !== each.pointer.sha256) throw new AssetError(`${each.path}: the cached copy is damaged`);
    await link(temporary, each.absolute);
  });
}

// The real file beside the pointer: installed when none is there; an existing one is only compared.
async function placeBeside(cached: string, each: FolderPointer): Promise<{ beside: boolean; problem?: string }> {
  const existing = await lstat(each.absolute).catch(() => null);
  if (existing !== null) {
    const same = existing.isFile() && (await fileDigest(each.absolute)).sha256 === each.pointer.sha256;
    if (!same) return { beside: false, problem: `${each.path}: ${BESIDE_DIFFERS}` };
    await ignoreInGit(each.absolute); // an earlier fetch may have stopped before its ignore rule
    return { beside: false };
  }
  await installBeside(cached, each);
  await ignoreInGit(each.absolute);
  return { beside: true };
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
    const known = await cache.verified(sha256, bytes);
    if (!known) await cache.put(sha256, bytes, await downloadBlob(client, blobOf(each)));
    const placed = options.beside ? await placeBeside(cache.pathOf(sha256), each) : { beside: false };
    if (placed.problem) problems.push(placed.problem);
    fetched.push({ path: each.path, downloaded: !known, beside: placed.beside });
  }
  if (options.only !== undefined && fetched.length === 0) problems.push(`${options.only}: no pointer stands for it`);
  return { fetched, problems };
}
