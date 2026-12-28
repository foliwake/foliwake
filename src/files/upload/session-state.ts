// A session as a request finds it: known, still open and not expired, its file still one the site takes, and, on
// the spool path, only the parts this server still holds (spool.ts). Shared by the status, part and complete steps.
import { retireSession } from './claims.js';
import type { UploadContext } from './context.js';
import { declareFor } from './catalog-files.js';
import type { DeclaredFile } from './declared.js';
import { UploadProblem, sessionConflict, unknownSession } from './problems.js';
import {
  type UploadSessionRecord,
  isExpired,
  isUploadId,
  nextPartOf,
  partCountOf,
  readSession,
  updateSession,
} from './sessions.js';
import { pruneSpool, removeSpool, spooledPrefix } from './spool.js';
import { storedState } from './stored.js';
import type { Stored } from './store-json.js';

const EXPIRED = { code: 'UPLOAD_EXPIRED', message: 'The upload session expired; start the upload again.' };

const isTheirs = (context: UploadContext, session: UploadSessionRecord): boolean =>
  session.principal === context.principal && (session.purpose ?? 'sources') === context.purpose;

/**
 * The session with this id as it is, or a 404: also for one of the other purpose, and of another principal (only its
 * own uploader uses a session directly; another caller waits through the batch check, and takes over only through the
 * claim).
 */
export async function sessionOf(context: UploadContext, id: string): Promise<Stored<UploadSessionRecord>> {
  if (!isUploadId(id)) throw unknownSession();
  const found = await readSession(context.site.store, id);
  if (found === null || !isTheirs(context, found.value)) throw unknownSession();
  return found;
}

/** Why a session that is not open takes no more parts. */
export function endedProblem(session: UploadSessionRecord): UploadProblem {
  if (session.state === 'complete') {
    return new UploadProblem(409, 'UPLOAD_COMPLETE', 'The upload is complete; the file is stored.');
  }
  const outcome = session.outcome ?? { code: 'UPLOAD_ENDED', message: 'The upload session ended.' };
  return new UploadProblem(410, outcome.code, outcome.message);
}

// The spool path: the parts this server no longer holds are forgotten, so the client sends them again.
async function heldBack(context: UploadContext, current: Stored<UploadSessionRecord>) {
  if (current.value.mode !== 'spool') return current;
  const held = await spooledPrefix(context.site, current.value);
  if (held.length === current.value.parts.length) return current;
  await completedIfStored(context, current);
  const shortened = await updateSession(context.site.store, current, { parts: held }, context.settings.now());
  if (!shortened) throw sessionConflict();
  await pruneSpool(context.site, shortened.value.id, context.run?.signal);
  return shortened;
}

/**
 * A session with every part whose file is stored already (its completion wrote the object and died before recording
 * it, on another process): recorded complete now, rather than rolled back for parts this server lacks. Throws the
 * completed session's problem then (409 UPLOAD_COMPLETE); returns when it is not so.
 */
async function completedIfStored(context: UploadContext, current: Stored<UploadSessionRecord>): Promise<void> {
  if (current.value.parts.length !== partCountOf(current.value)) return;
  const file = fileOfSession(context, current.value);
  const stored = await storedState(context.site.store, file, context.settings.verifyExisting, context.run);
  if (stored.status !== 'present') return;
  const completed = await updateSession(context.site.store, current, { state: 'complete' }, context.settings.now());
  if (!completed) throw sessionConflict();
  await removeSpool(context.site, current.value.id);
  throw endedProblem(completed.value);
}

/** An open, unexpired session, as far as this server holds its parts; otherwise the problem. */
export async function openSessionOf(context: UploadContext, id: string): Promise<Stored<UploadSessionRecord>> {
  const current = await sessionOf(context, id);
  if (current.value.state !== 'open') throw endedProblem(current.value);
  if (isExpired(current.value, context.settings.now())) {
    await retireSession(context, current, EXPIRED);
    throw new UploadProblem(410, EXPIRED.code, EXPIRED.message);
  }
  return heldBack(context, current);
}

/** The session's file under the site's settings now (they may have changed since it began), or the problem. */
export function fileOfSession(context: UploadContext, session: UploadSessionRecord): DeclaredFile {
  const { sha256, bytes, ext } = session;
  const declared = declareFor(context.purpose, context.site, { sha256, bytes, ext });
  if (!declared.ok) throw new UploadProblem(422, declared.refusal.code, declared.refusal.message);
  return declared.file;
}

/** What the client needs to go on: the state, and the part to send next. */
export function sessionStatus(session: UploadSessionRecord) {
  const { id, state, partBytes, expiresAt, bytes, sha256 } = session;
  return { id, sha256, bytes, state, partBytes, nextPart: nextPartOf(session), expiresAt };
}

const ABORTED = { code: 'UPLOAD_ABORTED', message: 'The upload was aborted by its client.' };

/** Aborts an open session: its store upload and spooled parts are dropped; a session already ended stays as it is. */
export async function abortUpload(context: UploadContext, id: string) {
  const current = await sessionOf(context, id);
  if (current.value.state === 'open' && !(await retireSession(context, current, ABORTED))) throw sessionConflict();
  const after = await sessionOf(context, id);
  return sessionStatus(after.value);
}
