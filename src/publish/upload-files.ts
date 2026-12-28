// Data file uploads of one operation (file-layer slice 4b): a pinned file is streamed to the store, never held
// whole in memory, through the store's putStreamCreateOnly (streaming put contract, file-layer §6.2). The file was
// hashed when the pin read it (src/files/publish-provider.ts); the store holds the stream to that size and
// SHA-256, so a file that changed since never becomes an object. A store without putStreamCreateOnly (none of the
// built-in ones) gets the file read whole, up to IN_MEMORY_UPLOAD_MAX_BYTES, and checked before it is sent.
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';

import { putImmutableStream } from '@foliwake/versioned-repository/store';

import { digestBytes } from '../shared/canonical.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { checkStoredFile, requireStreamFor } from '../store/whole-reads.js';
import { PublishError } from './errors.js';
import { putEntryObjectVerified } from './object-copy.js';
import type { UploadFile } from './snapshot.js';

/** The largest file a store without putStreamCreateOnly takes, read whole into memory (as before streaming). */
export const IN_MEMORY_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;

const READ_PIECE_BYTES = 1024 * 1024;

/** The pinned file as a stream, read in pieces as the store pulls them. */
export function fileStream(file: UploadFile): ReadableStream<Uint8Array> {
  const read = createReadStream(file.path, { highWaterMark: READ_PIECE_BYTES });
  return Readable.toWeb(read) as ReadableStream<Uint8Array>;
}

/** The digest (`sha256:<hex>`) of a pinned file, as upload sessions name bytes. */
export const fileDigestOf = (file: UploadFile): string => `sha256:${file.sha256}`;

// A store without streaming: the file read whole (within the limit), its SHA-256 checked, then put as bytes.
async function putReadWhole(store: Store, upload: FileUpload, verifyExisting: boolean): Promise<void> {
  const { key, file, contentType } = upload;
  if (file.bytes > IN_MEMORY_UPLOAD_MAX_BYTES) {
    throw new PublishError(
      'PUBLISH_DATA_LIMIT',
      `${key} is ${file.bytes} bytes; this store cannot write from a stream, so it takes files of at most ` +
        `${IN_MEMORY_UPLOAD_MAX_BYTES} bytes. Use a built-in store, or a smaller file. Nothing was published.`,
    );
  }
  const bytes = await readFile(file.path);
  if (digestBytes(bytes) !== fileDigestOf(file)) {
    throw new PublishError('PUBLISH_INTERNAL', `${key}: the pinned file changed after it was hashed. Try again.`);
  }
  await putEntryObjectVerified(store, { key, bytes, contentType }, verifyExisting);
}

/** One data file to store: its key, pinned file and content type. */
export interface FileUpload {
  key: string;
  file: UploadFile;
  contentType: string;
}

/**
 * A create-only upload of a pinned file, streamed. With verifyExisting (FOLIWAKE_VERIFY_EXISTING=1) an object that
 * was already there is read again, hashed as it arrives, and its SHA-256 compared (no ETag shortcut).
 */
export async function putFileVerified(store: Store, upload: FileUpload, verifyExisting: boolean): Promise<void> {
  const { key, file, contentType } = upload;
  requireStreamFor(store, key);
  if (!store.putStreamCreateOnly) return putReadWhole(store, upload, verifyExisting);
  const options = { bytes: file.bytes, sha256: file.sha256, contentType };
  const write = await putImmutableStream(store, key, () => fileStream(file), options);
  if (!verifyExisting || write.created) return;
  const found = await checkStoredFile(store, key, fileDigestOf(file), null);
  if (found.status !== 'same') {
    throw new StoreError('integrity', `Immutable key ${key} does not hold the bytes just stored there`);
  }
}
