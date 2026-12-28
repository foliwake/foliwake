// Upload sessions and upload claims (file-layer §6.2 "Resume"), records in the site's store:
//
//   uploads/<id>.json                    one session: what is uploaded, its parts so far, the running hash
//   uploads/claims/<sha256><ext>.json    which session uploads that file now (`catalog-<sha256><ext>.json` for the
// catalog)
//
// A session is changed only over the token it was read with, so two requests never both extend it. A claim lets a
// second uploader of the same file wait instead of sending the bytes again: while the claimed session is open and
// was active within CLAIM_IDLE_MS, the batch check answers `uploading`; after that, or once it ended without the
// object, the next caller takes the claim over. Nothing here is deleted (file-layer §11: nothing is deleted before
// slice 10a-2); a finished session and its claim stay as small records.
import { randomBytes } from 'node:crypto';

import type { SavedSha256 } from '../../shared/resumable-sha256.js';
import { StoreError } from '../../store/errors.js';
import { isSession } from './session-check.js';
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
  /** Begun for the media catalog; absent: for a data file of a source. */
  purpose?: 'catalog';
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
/** Uploads for the catalog have claims of their own: other rules judge them, so they join no session of a source. */
export const claimKey = ({ sha256, format, purpose }: Pick<DeclaredFile, 'sha256' | 'format' | 'purpose'>): string =>
  `uploads/claims/${purpose === undefined ? '' : `${purpose}-`}${sha256}${format.ext}.json`;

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
    ...(file.purpose === undefined ? {} : { purpose: file.purpose }),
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
// A claim this engine wrote for exactly this file, naming a session id it makes.
const isClaimOf = (claim: UploadClaim, file: DeclaredFile): boolean =>
  claim !== null &&
  typeof claim === 'object' &&
  claim.version === 1 &&
  claim.sha256 === file.sha256 &&
  claim.ext === file.format.ext &&
  typeof claim.session === 'string' &&
  isUploadId(claim.session);

/** The claim of a file, or null; a claim that is not this file's is an integrity failure (never followed). */
export async function readClaim(store: Store, file: DeclaredFile): Promise<Stored<UploadClaim> | null> {
  const found = await readRecord<UploadClaim>(store, claimKey(file));
  if (found === null || isClaimOf(found.value, file)) return found;
  throw new StoreError('integrity', `${claimKey(file)} is not this file's upload claim`);
}

const isSessionOf = (session: UploadSessionRecord, { sha256, format, purpose }: DeclaredFile): boolean =>
  session.sha256 === sha256 && session.ext === format.ext && session.purpose === purpose;

/** The session a claim of `file` names, or null; a session of another file is an integrity failure. */
export async function readClaimedSession(store: Store, file: DeclaredFile, claim: Stored<UploadClaim>) {
  const found = await readSession(store, claim.value.session);
  if (found === null || isSessionOf(found.value, file)) return found;
  throw new StoreError('integrity', `${claimKey(file)} names an upload session of another file`);
}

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
