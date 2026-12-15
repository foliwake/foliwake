// Multipart writes of the memory store (types.ts MultipartStore): parts are held in memory, each read whole and held
// to its declared size and SHA-256; completion joins the named parts create-only. For tests of the upload route.
import { randomBytes } from 'node:crypto';

import { MultipartUploadGone, StoreError } from './errors.js';
import { cancelQuietly, guardedBody, readGuarded } from './stream-body.js';
import type { MultipartStore, PutCreateOnlyResult, StoredPart, StreamPutOptions } from './types.js';

/** What the multipart members need of their memory store. */
export interface MultipartTarget {
  has(key: string): boolean;
  write(key: string, bytes: Uint8Array, contentType: string): string;
  /** A token for part bytes, as the store makes them for objects. */
  tokenFor(bytes: Uint8Array): string;
}

interface OpenUpload {
  key: string;
  contentType: string;
  parts: Map<number, { bytes: Buffer; token: string }>;
}

const isPartNumber = (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= 10_000;

/** The multipart members of a memory store, plus how many uploads are open (a test reads it). */
export function memoryMultipart(target: MultipartTarget): MultipartStore & { openUploads(): number } {
  const uploads = new Map<string, OpenUpload>();
  const uploadOf = (key: string, uploadId: string): OpenUpload => {
    const upload = uploads.get(uploadId);
    if (!upload || upload.key !== key) throw new MultipartUploadGone(`multipart ${key}: no such upload`);
    return upload;
  };
  return {
    async createMultipart(key, { contentType = 'application/octet-stream' } = {}) {
      const uploadId = randomBytes(12).toString('hex');
      uploads.set(uploadId, { key, contentType, parts: new Map() });
      return { uploadId };
    },
    async putPart(key, uploadId, partNumber, body, options: StreamPutOptions) {
      let upload: OpenUpload;
      try {
        if (!isPartNumber(partNumber)) throw new TypeError(`putPart ${key}: part number ${partNumber}`);
        upload = uploadOf(key, uploadId);
      } catch (error) {
        await cancelQuietly(body, error);
        throw error;
      }
      const bytes = await readGuarded(guardedBody(body, options, `putPart ${key} ${partNumber}`));
      const token = target.tokenFor(bytes);
      upload.parts.set(partNumber, { bytes, token });
      return { token };
    },
    async completeMultipartCreateOnly(key, uploadId, parts) {
      const upload = uploadOf(key, uploadId);
      const joined = joinParts(key, upload, parts);
      if (target.has(key)) return { status: 'exists' } as PutCreateOnlyResult;
      const token = target.write(key, joined, upload.contentType);
      uploads.delete(uploadId);
      return { status: 'created', token } as PutCreateOnlyResult;
    },
    async abortMultipart(key, uploadId) {
      const upload = uploads.get(uploadId);
      if (upload === undefined) return; // completed or aborted already
      if (upload.key !== key) throw new StoreError('unavailable', `abortMultipart ${key}: no such upload`);
      uploads.delete(uploadId);
    },
    multipartCreateOnly: async () => true,
    openUploads: () => uploads.size,
  };
}

// The named parts in order, each the one its token names; anything else fails as S3's InvalidPart does.
function joinParts(key: string, upload: OpenUpload, parts: readonly StoredPart[]): Buffer {
  const pieces = parts.map(({ partNumber, token }, index) => {
    const part = upload.parts.get(partNumber);
    const inOrder = index === 0 || partNumber > (parts[index - 1] as StoredPart).partNumber;
    if (!part || part.token !== token || !inOrder) {
      throw new StoreError('unavailable', `completeMultipart ${key}: part ${partNumber} is not the one named`);
    }
    return part.bytes;
  });
  if (pieces.length === 0) throw new StoreError('unavailable', `completeMultipart ${key}: no parts`);
  return Buffer.concat(pieces);
}
