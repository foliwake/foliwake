// The kinds of storage as the Storage tab names them. The kind itself is the engine's rule
// (src/shared/storage-kind.ts, shared so that the dashboard and the engine agree); the summary of a site's
// storage comes from core (`sites.storageSummary`), this file only words the kinds.
import { storageKind, usesKeys, type StorageKind } from '../../../../src/shared/storage-kind';

export { storageKind, usesKeys, type StorageKind };

/** The kind's name as the summary says it. */
export const KIND_NAME: Record<StorageKind, string> = {
  local: 'this server’s disk',
  r2: 'Cloudflare R2',
  s3: 'AWS S3',
  other: 'an S3-compatible service',
};

/** The kind as a choice of "Move storage…" names it. */
export const KIND_TITLE: Record<StorageKind, string> = {
  local: 'This server’s disk',
  r2: 'Cloudflare R2',
  s3: 'AWS S3',
  other: 'Other S3-compatible',
};
