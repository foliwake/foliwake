// `GET /api/sites/<site>/files/<sha256>.<ext>` (file-layer slice 4d, `foliwake asset fetch`): the stored bytes of a
// data file of the site, whole, to a caller with `files.read` on it (files-routes.ts checks who asks). Only keys of
// the shared media folder are read, of a kind the site takes; the type comes from the registry. The caller verifies
// the SHA-256 of what it received before it keeps a byte (src/files/local/blob-cache.ts). A large indexed file is sent
// only with its receipt: without one nobody has checked it whole. Ranges and download
// `href`s in the batch check come later, with pull and the dev cache. An original (a key of the private class) is never
// sent here, whatever the site's settings, and the store is not asked.
//
// A file of the media catalog that is only downloaded (`.fwdl`, media-catalog.md §8.1) is sent whatever the site's
// `files` setting says, with the headers of its policy, and only as a stream: it may have any size.
import type { ServerResponse } from 'node:http';

import { DOWNLOAD_ONLY_EXTENSION, downloadOnlyHeaders, isDownloadOnly } from '@foliwake/release-formats/download-only';

import { OriginalUnavailable, type Reading, storedPieces } from '../catalog/index.js';
import { storedKeyOf } from '../files/key-class.js';
import { formatOf, kindFor, originalKindFor } from '../files/kinds.js';
import { type UploadContext, isLarge } from '../files/upload/context.js';
import { type DeclaredFile, extensionOf, mediaKeyOf } from '../files/upload/declared.js';
import { UploadProblem } from '../files/upload/problems.js';
import { hasReceipt } from '../files/upload/receipts.js';
import type { Store } from '../store/types.js';
import { DOWNLOADS_HELD_BYTES, type DownloadBound, downloads } from './download-bound.js';
import { type OpenedFile, sendInPieces } from './stream-answer.js';
import { SECURITY_HEADERS } from './wire.js';

const NOT_STORED = () => new UploadProblem(404, 'FILE_NOT_STORED', "The site's store does not hold this file.");

// Nothing that names bytes by hash alone sends an original (docs/contracts/media-catalog.md §8); no store read.
const ORIGINAL_BY_HASH = () =>
  new UploadProblem(422, 'FILE_ORIGINAL_NOT_BY_HASH', 'An original is not sent by its hash; it is read by its item.');

const NOT_VERIFIED = () =>
  new UploadProblem(409, 'FILE_NOT_VERIFIED', 'The store holds this file, but no check of the whole file has passed.');

const NOT_STREAMED = () =>
  new UploadProblem(503, 'FILE_NOT_STREAMED', "The site's store cannot stream, and this file is not read whole.");

type FileRequest = { sha256: string; ext: string };

// The file asked for, without its size, when the site takes its kind.
function askedFile(context: UploadContext, request: FileRequest): Omit<DeclaredFile, 'bytes'> {
  const extension = extensionOf(request.ext) ?? '';
  if (originalKindFor(extension) !== null) throw ORIGINAL_BY_HASH();
  const { settings } = context.site;
  if (settings === null) throw new UploadProblem(422, 'FILES_NOT_ENABLED', 'This site takes no data files.');
  const kind = kindFor(extension, settings);
  const format = kind && formatOf(kind, extension);
  if (!kind || !format)
    throw new UploadProblem(422, 'FILE_KIND_NOT_ALLOWED', `This site does not take ${extension} files.`);
  return { sha256: request.sha256, kind, format, key: mediaKeyOf(request.sha256, format) };
}

const UNREAD = () =>
  new UploadProblem(503, 'FILE_UNREAD', "The site's store did not give this file; send the same request again.");

/** A stored object before anybody reads it: its size, how to let it go, and its bytes for the answer. */
interface Opened {
  size: number;
  cancel(): void;
  body(): AsyncGenerator<Uint8Array>;
}

async function* oneBody(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

// The object opened: the store's own stream, or its bytes read whole on a store without streaming reads.
async function openStored(store: Store, key: string, reading: Reading): Promise<Opened | null> {
  if (store.getStream) {
    const found = await store.getStream(key, { signal: reading.signal });
    if (found.status !== 'ok') return null;
    const { stream, size } = found;
    return { size, cancel: () => void stream.cancel().catch(() => {}), body: () => storedPieces(stream, reading) };
  }
  const found = await store.get(key, { signal: reading.signal });
  if (found.status !== 'ok') return null;
  return { size: found.body.byteLength, cancel: () => {}, body: () => oneBody(found.body) };
}

/** How many bytes of an object the store holds in memory while it is sent; of one it reads whole, all of them. */
async function heldOf(store: Store, key: string): Promise<number> {
  if (store.heldByStream) return store.heldByStream(key);
  if (store.getStream) return 0;
  const found = await store.head?.(key);
  if (found === undefined) return DOWNLOADS_HELD_BYTES;
  return found.status === 'ok' ? found.size : 0;
}

// Refuses a large file without its receipt; any other file is sent as it is stored.
async function requireVerified(context: UploadContext, file: DeclaredFile): Promise<void> {
  if (!isLarge(file, context.run)) return;
  if (!(await hasReceipt(context.site.store, file))) throw NOT_VERIFIED();
}

/** A file to send: its key, the check before it is sent, and the headers beside those of every answer. */
interface Asked {
  key: string;
  check(size: number): Promise<void>;
  headers(own: Record<string, string>): Record<string, string>;
}

// A file that is only downloaded: no kind and no receipt; the caller checks its SHA-256 as of any file.
function askedDownloadOnly(context: UploadContext, sha256: string): Asked {
  if (!context.site.store.getStream) throw NOT_STREAMED();
  const key = storedKeyOf('media', sha256, DOWNLOAD_ONLY_EXTENSION);
  return { key, check: async () => {}, headers: downloadOnlyHeaders };
}

function askedDataFile(context: UploadContext, request: FileRequest): Asked {
  const file = askedFile(context, request);
  const own = { 'content-type': file.format.contentType, 'content-disposition': 'attachment' };
  return {
    key: file.key,
    check: (bytes) => requireVerified(context, { ...file, bytes }),
    headers: (shared) => ({ ...shared, ...own }),
  };
}

async function openChecked(store: Store, asked: Asked, reading: Reading): Promise<OpenedFile> {
  const found = await openStored(store, asked.key, reading);
  reading.moved();
  if (found === null) throw NOT_STORED();
  try {
    await asked.check(found.size);
  } catch (error) {
    found.cancel();
    throw error;
  }
  return {
    headers: asked.headers({ ...SECURITY_HEADERS, 'content-length': String(found.size) }),
    pieces: found.body(),
  };
}

/** Sends the stored file; a refusal before any byte throws UploadProblem. */
export async function sendDownload(
  res: ServerResponse,
  context: UploadContext,
  request: FileRequest,
  { gone, others = downloads, idleMs }: { gone: AbortSignal; others?: DownloadBound; idleMs?: number },
): Promise<void> {
  const { store } = context.site;
  const asked = isDownloadOnly(request.ext)
    ? askedDownloadOnly(context, request.sha256)
    : askedDataFile(context, request);
  const open = (reading: Reading) => openChecked(store, asked, reading);
  try {
    await others.run((hold) => {
      const admit = async () => hold(await heldOf(store, asked.key));
      return sendInPieces(res, { admit, open }, { gone, idleMs });
    });
  } catch (error) {
    if (res.headersSent || !(error instanceof OriginalUnavailable)) throw error;
    throw error.why === 'unread' ? UNREAD() : NOT_STORED();
  }
}
