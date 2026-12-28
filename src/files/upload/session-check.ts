// Whether a stored record is an upload session this engine wrote (sessions.ts readSession): its fields name local
// paths (spool.ts), the object key, the store's multipart upload and the parts a completion joins, so a record that
// does not hold together is never used. Checked: the id, the key the hash and extension give, the size of every
// part by its place, the travel mode's own fields (store parts rising, tokens; or none of them on the spool path),
// and the running hash covering exactly the parts received (or the digest once all came).
import { storedKeyOf } from '../key-class.js';
import { originalKindFor } from '../kinds.js';
import { isUploadId, partCountOf, partSizeOf, type ReceivedPart, type UploadSessionRecord } from './sessions.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;
const EXTENSION = /^\.[a-z0-9]{1,16}$/;
const MODES: readonly unknown[] = ['multipart', 'spool'];
const STATES: readonly unknown[] = ['open', 'complete', 'refused', 'aborted'];

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isHex = (value: unknown): boolean => typeof value === 'string' && SHA256_HEX.test(value);

// The key of the file: of the private class only for a picture, which only the catalog uploads in parts.
function isKeyRight({ key, sha256, ext, purpose }: UploadSessionRecord): boolean {
  const isPicture = originalKindFor(ext) !== null;
  if (purpose !== undefined && purpose !== 'catalog') return false;
  if (isPicture && purpose !== 'catalog') return false;
  return key === storedKeyOf(isPicture ? 'private' : 'media', sha256, ext);
}

// The declared file: hash, size, part size, and the key they give.
function isDeclared(value: UploadSessionRecord): boolean {
  const sized = isCount(value.bytes) && isCount(value.partBytes) && value.partBytes % 64 === 0;
  const named = isHex(value.sha256) && typeof value.ext === 'string' && EXTENSION.test(value.ext);
  return sized && named && isKeyRight(value);
}

// Parts numbered in order from 1, each of the size its place gives it, never more than the file has.
function arePartsInPlace(value: UploadSessionRecord): boolean {
  if (!Array.isArray(value.parts) || value.parts.length > partCountOf(value)) return false;
  return value.parts.every(
    (part: ReceivedPart, index) =>
      part.n === index + 1 && part.bytes === partSizeOf(value, part.n) && isHex(part.sha256),
  );
}

// Multipart: every part has its own rising store part number (within those reserved) and a token.
function areStorePartsRight(value: UploadSessionRecord): boolean {
  const used = value.storePartsUsed ?? 0;
  return value.parts.every((part, index) => {
    const previous = index === 0 ? 0 : (value.parts[index - 1]?.storePart ?? Infinity);
    const isNumbered = isCount(part.storePart) && part.storePart > previous && part.storePart <= used;
    return isNumbered && typeof part.token === 'string' && part.token !== '';
  });
}

// Multipart: the running hash covers the parts received; once all came, the digest of the whole file stands instead.
function isHashRight(value: UploadSessionRecord): boolean {
  const received = value.parts.reduce((sum, part) => sum + part.bytes, 0);
  if (value.parts.length === partCountOf(value)) return isHex(value.digest);
  if (value.parts.length === 0) return value.hash === undefined;
  return value.hash !== undefined && value.hash.bytes === received;
}

// The fields of the travel mode, and none of the other's.
function isTravelRight(value: UploadSessionRecord): boolean {
  if (value.mode === 'spool') {
    const noStoreFields = value.storeUploadId === undefined && value.hash === undefined;
    return noStoreFields && value.parts.every((part) => part.storePart === undefined && part.token === undefined);
  }
  const begun = value.parts.length === 0 || typeof value.storeUploadId === 'string';
  return begun && areStorePartsRight(value) && isHashRight(value);
}

/** Whether `value` is a session this engine wrote under `id`. */
export function isSession(value: UploadSessionRecord, id: string): boolean {
  const looksRight = value !== null && typeof value === 'object' && value.id === id && isUploadId(id);
  if (!looksRight || !isDeclared(value) || !arePartsInPlace(value)) return false;
  const kinds = MODES.includes(value.mode) && STATES.includes(value.state) && typeof value.principal === 'string';
  const isWholeIfComplete = value.state !== 'complete' || value.parts.length === partCountOf(value);
  return kinds && isWholeIfComplete && isTravelRight(value);
}
