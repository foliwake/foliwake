// The upload claim of a file: which session uploads it now, so that a second uploader waits. The batch check of a
// missing file larger than one part either gets a session to upload into (a new one, or the caller's own open one,
// to resume) or is told to wait because another caller's session is active. A session idle for CLAIM_IDLE_MS,
// expired or ended without the object is taken over: marked aborted over its token (so a part that arrives at the
// same moment loses), its store upload aborted, and a new session claimed.
import { hasMultipart } from '@foliwake/versioned-repository/store';

import { refusal } from '../../core/errors.js';
import { UploadProblem, sessionConflict } from './problems.js';
import { type UploadContext, modeOf } from './context.js';
import type { DeclaredFile } from './declared.js';
import {
  type UploadClaim,
  type UploadSessionRecord,
  createSession,
  holdsClaim,
  isExpired,
  partCountOf,
  readClaim,
  readClaimedSession,
  readSession,
  updateSession,
  writeClaim,
} from './sessions.js';
import { removeSpool } from './spool.js';
import type { Stored } from './store-json.js';

/** A session to upload into (`fresh`: begun by this call), or another caller's active session to wait for. */
export type ClaimAnswer = { use: UploadSessionRecord; fresh: boolean } | { wait: UploadSessionRecord };

const ATTEMPTS = 4;

// The caller's own open session, which it may resume whatever its idle time.
const isOwnOpen = (context: UploadContext, session: UploadSessionRecord): boolean =>
  session.state === 'open' && session.principal === context.principal && !isExpired(session, context.settings.now());

const REDECLARED = { code: 'UPLOAD_REDECLARED', message: 'The same file was declared again with another size.' };

/** Ends a session that no longer holds its claim; false when it changed meanwhile (it is active after all). */
export async function retireSession(
  context: UploadContext,
  current: Stored<UploadSessionRecord>,
  outcome: { code: string; message: string },
  end: Pick<UploadSessionRecord, 'state' | 'outcome'> = { state: 'aborted', outcome },
): Promise<boolean> {
  const { store } = context.site;
  if (current.value.state !== 'open') return true;
  const retired = await updateSession(store, current, end, context.settings.now());
  if (!retired) return false;
  await abortStoreUpload(context, current.value);
  await removeSpool(context.site, current.value.id);
  return true;
}

const UPLOAD_GONE = {
  code: 'UPLOAD_GONE',
  message: 'The store no longer has this upload (a bucket rule may have removed it); ask the batch check again.',
};

/**
 * Whether a session was ended by a request that saw its file stored, or its store upload gone, rather than by its
 * caller (an abort) or another caller (a takeover): a completion that stored the file meanwhile records it complete.
 */
export const isEndedBySight = (session: UploadSessionRecord): boolean =>
  session.state === 'aborted' && [NOT_NEEDED.code, UPLOAD_GONE.code].includes(session.outcome?.code ?? '');

/**
 * Ends a session whose store upload is gone (a bucket lifecycle rule removed it, or it ended elsewhere): its parts
 * can never be joined, so the next batch check begins a new session. The problem to answer: 410 UPLOAD_GONE.
 */
export async function endGoneUpload(context: UploadContext, current: Stored<UploadSessionRecord>) {
  await endSession(context, current.value.id, UPLOAD_GONE, (session) => session.state === 'open');
  return new UploadProblem(410, UPLOAD_GONE.code, UPLOAD_GONE.message);
}

/** Drops a session's parts at the store; best effort (a store lifecycle rule removes what is left). */
export async function abortStoreUpload(context: UploadContext, session: UploadSessionRecord): Promise<void> {
  const { store } = context.site;
  if (session.storeUploadId === undefined || !hasMultipart(store)) return;
  await store.abortMultipart(session.key, session.storeUploadId).catch(() => {});
}

const TAKEN_OVER = { code: 'UPLOAD_TAKEN_OVER', message: 'Another upload of the same file took over this session.' };

// What the current claim says: use or wait for its session, or null when the claim is free to take.
async function claimedSession(
  context: UploadContext,
  file: DeclaredFile,
  claim: Stored<UploadClaim>,
): Promise<ClaimAnswer | 'retry' | null> {
  const current = await readClaimedSession(context.site.store, file, claim);
  if (current === null) return null;
  const isOwn = isOwnOpen(context, current.value);
  if (isOwn && current.value.bytes === file.bytes) return { use: current.value, fresh: false };
  if (!isOwn && holdsClaim(current.value, context.settings.now())) return { wait: current.value };
  const outcome = isOwn ? REDECLARED : TAKEN_OVER; // the caller's own session of another size is ended too
  return (await retireSession(context, current, outcome)) ? null : 'retry';
}

// A new session, claimed over `previous`; null when another caller claimed the file first.
async function claimNew(context: UploadContext, file: DeclaredFile, previous: Stored<UploadClaim> | null) {
  const { store } = context.site;
  const { partBytes, now } = context.settings;
  const mode = await modeOf(store, file, context.run);
  const created = await createSession(store, { file, mode, partBytes, principal: context.principal, now: now() });
  if (await writeClaim(store, file, created.value.id, previous)) return created.value;
  const unused = { code: 'UPLOAD_CLAIMED', message: 'Another upload claimed the same file first.' };
  await updateSession(store, created, { state: 'aborted', outcome: unused }, now());
  return null;
}

const NOT_NEEDED = { code: 'UPLOAD_NOT_NEEDED', message: 'The file was stored by another upload meanwhile.' };

/**
 * Ends the session with this id while `stillToEnd` says so of it, read again after each lost write (a part that came
 * meanwhile changed it); a conflict when it keeps changing.
 */
// How a session that is not needed ends: complete when its file is stored and every part of it came (a completion
// that died after writing the object, so a later completion of it answers present), aborted otherwise.
function endOf(session: UploadSessionRecord, outcome: { code: string; message: string }, fileStored: boolean) {
  const isWhole = fileStored && session.parts.length === partCountOf(session);
  return isWhole ? { state: 'complete' as const } : { state: 'aborted' as const, outcome };
}

async function endSession(
  context: UploadContext,
  id: string,
  outcome: { code: string; message: string },
  stillToEnd: (session: UploadSessionRecord) => boolean,
  fileStored = false,
): Promise<void> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const current = await readSession(context.site.store, id);
    if (current === null || !stillToEnd(current.value)) return;
    if (await retireSession(context, current, outcome, endOf(current.value, outcome, fileStored))) return;
  }
  throw sessionConflict();
}

/** Ends a session begun for a file that turned out to be stored already (another upload finished meanwhile). */
export function dropUnneeded(context: UploadContext, session: UploadSessionRecord): Promise<void> {
  return endSession(context, session.id, NOT_NEEDED, () => true);
}

/**
 * Ends the caller's own open session of `file` declared with another size, when the file now travels without a
 * session (one PUT): otherwise it would stay open with its store upload.
 */
export async function endOwnRedeclared(context: UploadContext, file: DeclaredFile): Promise<void> {
  const claim = await readClaim(context.site.store, file);
  if (claim === null || (await readClaimedSession(context.site.store, file, claim)) === null) return;
  const isRedeclared = (session: UploadSessionRecord) => isOwnOpen(context, session) && session.bytes !== file.bytes;
  await endSession(context, claim.value.session, REDECLARED, isRedeclared);
}

/**
 * Ends the claimed session of a file that is stored now when it is the caller's own or idle: an upload whose object
 * was written before its completion was recorded (a server that died there) is never completed by its client, which
 * finds the file present. Another caller's active session is left to finish (its completion answers present).
 */
export async function endUnfinished(context: UploadContext, file: DeclaredFile): Promise<void> {
  const claim = await readClaim(context.site.store, file);
  if (claim === null || (await readClaimedSession(context.site.store, file, claim)) === null) return;
  const now = context.settings.now();
  const isUnfinished = (session: UploadSessionRecord) =>
    session.state === 'open' &&
    session.bytes === file.bytes &&
    (session.principal === context.principal || !holdsClaim(session, now));
  await endSession(context, claim.value.session, NOT_NEEDED, isUnfinished, true);
}

/** The session the caller uploads `file` into, or the active session it should wait for. */
export async function claimUpload(context: UploadContext, file: DeclaredFile): Promise<ClaimAnswer> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const claim = await readClaim(context.site.store, file);
    const claimed = claim === null ? null : await claimedSession(context, file, claim);
    if (claimed === 'retry') continue;
    if (claimed !== null) return claimed;
    const session = await claimNew(context, file, claim);
    if (session !== null) return { use: session, fresh: true };
  }
  throw refusal('UPLOAD_BUSY', 'busy', 'Several uploads of this file started at once; try again.');
}
