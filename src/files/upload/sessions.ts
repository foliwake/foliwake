// Upload sessions and upload claims (file-layer §6.2 "Resume"), records in the site's store:
//
//   uploads/<id>.json                    one session: what is uploaded, its parts so far, the running hash
//   uploads/claims/<sha256><ext>.json    which session uploads that file now
//
// A session is changed only over the token it was read with, so two requests never both extend it. A claim lets a
// second uploader of the same file wait instead of sending the bytes again: while the claimed session is open and
// was active within CLAIM_IDLE_MS, the batch check answers `uploading`; after that, or once it ended without the
// object, the next caller takes the claim over. Nothing here is deleted (file-layer §11: nothing is deleted before
// slice 10a-2); a finished session and its claim stay as small records.
import { randomBytes } from 'node:crypto';

import type { SavedSha256 } from '../../shared/resumable-sha256.js';
import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import type { DeclaredFile } from './declared.js';
import { type Stored, createRecord, readRecord, replaceRecord } from './store-json.js';

/** A session with no part for this long no longer holds its claim. */
export const CLAIM_IDLE_MS = 10 * 60 * 1000;
/** A session expires this long after it began (file-layer §6.2: stale sessions expire after 7 days). */
export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** `multipart`: parts go to the store's multipart upload; `spool`: to this server's scratch disk (spool.ts). */
export type UploadMode = 'multipart' | 'spool';

export type SessionState = 'open' | 'complete' | 'refused' | 'aborted';

/**
 * One part received: its number (from 1), size and SHA-256; on the multipart path also the store's part number and
 * token for it. Every attempt at a part gets its own store part number (parts.ts), so no write replaces a part.
 */
export interface ReceivedPart {
  n: number;
  bytes: number;
  sha256: string;
  storePart?: number;
  token?: string;
}

export interface UploadSessionRecord {
  version: 1;
  id: string;
  sha256: string;
  bytes: number;
  /** The format's extension, with the dot. */
  ext: string;
  key: string;
  mode: UploadMode;
  partBytes: number;
  parts: ReceivedPart[];
  /** Multipart: the store's upload id, once the first part came. */
  storeUploadId?: string;
  /** Multipart: the last store part number given to an attempt at a part. */
  storePartsUsed?: number;
  /** Multipart: the running SHA-256 after the last part received, until the final part came. */
  hash?: SavedSha256;
  /** Multipart: the SHA-256 of the whole file, once its final part came. */
  digest?: string;
  /** Multipart, `head` formats: the first bytes the format's check reads, base64. */
  head?: string;
  state: SessionState;
  /** Why a session was refused or aborted. */
  outcome?: { code: string; message: string };
  principal: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface UploadClaim {
  version: 1;
  session: string;
  sha256: string;
  ext: string;
}

const UPLOAD_ID = /^up_[0-9a-f]{32}$/;

export const isUploadId = (value: string): boolean => UPLOAD_ID.test(value);
export const sessionKey = (id: string): string => `uploads/${id}.json`;
export const claimKey = (file: Pick<DeclaredFile, 'sha256' | 'format'>): string =>
  `uploads/claims/${file.sha256}${file.format.ext}.json`;

/** The part a session expects next. */
export const nextPartOf = (session: UploadSessionRecord): number => session.parts.length + 1;

/** How many parts the file has, and the size of part `n`. */
export const partCountOf = (session: Pick<UploadSessionRecord, 'bytes' | 'partBytes'>): number =>
  Math.ceil(session.bytes / session.partBytes);

export function partSizeOf(session: Pick<UploadSessionRecord, 'bytes' | 'partBytes'>, n: number): number {
  const count = partCountOf(session);
  return n < count ? session.partBytes : session.bytes - (count - 1) * session.partBytes;
}

export const isExpired = (session: UploadSessionRecord, now: number): boolean => Date.parse(session.expiresAt) <= now;

/** Whether an open session still holds its claim: active recently and not expired. */
export function holdsClaim(session: UploadSessionRecord, now: number): boolean {
  if (session.state !== 'open' || isExpired(session, now)) return false;
  return now - Date.parse(session.updatedAt) < CLAIM_IDLE_MS;
}

/** What a new session needs: the file, how it travels, who starts it, and when. */
export interface NewSession {
  file: DeclaredFile;
  mode: UploadMode;
  partBytes: number;
  principal: string;
  now: number;
}

/** A new open session, written create-only (its id is new). */
export async function createSession(store: Store, request: NewSession): Promise<Stored<UploadSessionRecord>> {
  const { file, mode, partBytes, principal, now } = request;
  const at = new Date(now).toISOString();
  const session: UploadSessionRecord = {
    version: 1,
    id: `up_${randomBytes(16).toString('hex')}`,
    sha256: file.sha256,
    bytes: file.bytes,
    ext: file.format.ext,
    key: file.key,
    mode,
    partBytes,
    parts: [],
    state: 'open',
    principal,
    createdAt: at,
    updatedAt: at,
    expiresAt: new Date(now + SESSION_LIFETIME_MS).toISOString(),
  };
  const written = await createRecord(store, sessionKey(session.id), session);
  if (!written) throw new Error(`upload session ${session.id} exists already`); // 128 random bits
  return written;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const MODES: readonly unknown[] = ['multipart', 'spool'];
const STATES: readonly unknown[] = ['open', 'complete', 'refused', 'aborted'];

// A part as this engine records it: numbered in order from 1, sized, hashed.
const isPart = (part: ReceivedPart, index: number): boolean =>
  part.n === index + 1 &&
  isCount(part.bytes) &&
  typeof part.sha256 === 'string' &&
  SHA256_HEX.test(part.sha256) &&
  (part.storePart === undefined || isCount(part.storePart));

/**
 * Whether a stored record is a session this engine wrote under `id`: its fields name local paths (spool.ts), so a
 * record that is not is never used.
 */
function isSession(value: UploadSessionRecord, id: string): boolean {
  const looksRight = value !== null && typeof value === 'object' && value.id === id && isUploadId(id);
  if (!looksRight) return false;
  const fields = SHA256_HEX.test(String(value.sha256)) && isCount(value.bytes) && isCount(value.partBytes);
  const kinds = MODES.includes(value.mode) && STATES.includes(value.state) && typeof value.principal === 'string';
  return fields && kinds && value.partBytes % 64 === 0 && Array.isArray(value.parts) && value.parts.every(isPart);
}

/** The session with this id, or null; a record that is not a session this engine wrote is an integrity failure. */
export async function readSession(store: Store, id: string): Promise<Stored<UploadSessionRecord> | null> {
  const found = await readRecord<UploadSessionRecord>(store, sessionKey(id));
  if (found === null || isSession(found.value, id)) return found;
  throw new StoreError('integrity', `${sessionKey(id)} is not an upload session`);
}

/** The session changed by `change`, written over the token read; null when another write came first. */
export function updateSession(
  store: Store,
  current: Stored<UploadSessionRecord>,
  change: Partial<UploadSessionRecord>,
  now: number,
) {
  const value = { ...current.value, ...change, updatedAt: new Date(now).toISOString() };
  return replaceRecord(store, sessionKey(value.id), value, current.token);
}

/** The claim of a file, or null. */
export const readClaim = (store: Store, file: DeclaredFile) => readRecord<UploadClaim>(store, claimKey(file));

const claimOf = (file: DeclaredFile, session: string): UploadClaim => ({
  version: 1,
  session,
  sha256: file.sha256,
  ext: file.format.ext,
});

/** Claims the file for `session`: created when there is none, else over `previous`; false when another came first. */
export async function writeClaim(
  store: Store,
  file: DeclaredFile,
  session: string,
  previous: Stored<UploadClaim> | null,
): Promise<boolean> {
  const value = claimOf(file, session);
  if (previous === null) return (await createRecord(store, claimKey(file), value)) !== null;
  return (await replaceRecord(store, claimKey(file), value, previous.token)) !== null;
}
