// `GET /api/sites/<site>/files/<sha256>.<ext>` (file-layer slice 4d, `foliwake asset fetch`): the stored bytes of a
// data file of the site, whole, to a caller with `files.read` on it (files-routes.ts checks who asks). Only keys of
// the shared media folder are read, of a kind the site takes; the type comes from the registry. The caller verifies
// the SHA-256 of what it received before it keeps a byte (src/files/local/blob-cache.ts). A large indexed file is sent
// only with its receipt: without one nobody has checked it whole. Ranges and download
// `href`s in the batch check come later, with pull and the dev cache.
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ServerResponse } from 'node:http';

import { formatOf, kindFor } from '../files/kinds.js';
import { type UploadContext, isLarge } from '../files/upload/context.js';
import { type DeclaredFile, extensionOf, mediaKeyOf } from '../files/upload/declared.js';
import { UploadProblem } from '../files/upload/problems.js';
import { hasReceipt } from '../files/upload/receipts.js';
import { SECURITY_HEADERS } from './wire.js';

const NOT_STORED = () => new UploadProblem(404, 'FILE_NOT_STORED', "The site's store does not hold this file.");

const NOT_VERIFIED = () =>
  new UploadProblem(409, 'FILE_NOT_VERIFIED', 'The store holds this file, but no check of the whole file has passed.');

// The file asked for, without its size, when the site takes its kind.
function askedFile(context: UploadContext, request: { sha256: string; ext: string }): Omit<DeclaredFile, 'bytes'> {
  const { settings } = context.site;
  if (settings === null) throw new UploadProblem(422, 'FILES_NOT_ENABLED', 'This site takes no data files.');
  const extension = extensionOf(request.ext) ?? '';
  const kind = kindFor(extension, settings);
  const format = kind && formatOf(kind, extension);
  if (!kind || !format)
    throw new UploadProblem(422, 'FILE_KIND_NOT_ALLOWED', `This site does not take ${extension} files.`);
  return { sha256: request.sha256, kind, format, key: mediaKeyOf(request.sha256, format) };
}

// The object as a stream: the store's own, or its bytes read whole on a store without streaming reads.
async function storedStream(context: UploadContext, key: string) {
  const { store } = context.site;
  if (store.getStream) {
    const found = await store.getStream(key);
    return found.status === 'ok' ? { stream: Readable.fromWeb(found.stream as never), size: found.size } : null;
  }
  const found = await store.get(key);
  return found.status === 'ok' ? { stream: Readable.from([found.body]), size: found.body.byteLength } : null;
}

// Refuses a large file without its receipt and lets its stream go; any other file is sent as it is stored.
async function requireVerified(context: UploadContext, file: DeclaredFile, stream: Readable): Promise<void> {
  if (!isLarge(file, context.run)) return;
  let isVerified = false;
  try {
    isVerified = await hasReceipt(context.site.store, file);
  } finally {
    if (!isVerified) stream.destroy();
  }
  if (!isVerified) throw NOT_VERIFIED();
}

/** Sends the stored file; a refusal before any byte throws UploadProblem. */
export async function sendDownload(
  res: ServerResponse,
  context: UploadContext,
  request: { sha256: string; ext: string },
): Promise<void> {
  const asked = askedFile(context, request);
  const found = await storedStream(context, asked.key);
  if (found === null) throw NOT_STORED();
  await requireVerified(context, { ...asked, bytes: found.size }, found.stream);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': asked.format.contentType,
    'content-length': String(found.size),
    'content-disposition': 'attachment',
  });
  await pipeline(found.stream, res);
}
