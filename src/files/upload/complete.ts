// `POST <session>/complete` (file-layer §6.2): the object becomes visible only when the whole file has the declared
// size and SHA-256 and passed its format's check. Multipart: the running hash's digest and the head kept from the
// first part are checked, then CompleteMultipartUpload create-only; otherwise the store upload is aborted. Spool:
// the spooled parts are read once to hash and check them (a `whole` format in memory, at most WHOLE_VALIDATION_MAX; a
// `stream` format is then read again whole, in windows, by a check thread, before anything is written),
// then streamed to the store create-only (putStreamCreateOnly holds them to the size and SHA-256 once more). An
// object that is already there (another upload of the same file won) is checked like any stored object (stored.ts)
// and answers `present`. The receipt is written after the object; the session is marked complete last, so a
// completion that died half-way is asked again, on any server process: a session with every part whose object
// exists completes without its parts.
//
// A large indexed file (context.ts isLarge) is stored before its whole check: its completion checks the digest, joins
// the parts, writes no receipt and starts the check (large-checks.ts), so it answers `verifying`, or `unverified` when
// the check cannot start now, never `present`. A completion asked again starts nothing: it says how the file stands.
import { createHash } from 'node:crypto';

import {
  MultipartUploadGone,
  type StoredPart,
  hasMultipart,
  putImmutableStream,
} from '@foliwake/versioned-repository/store';

import { unlessAborted } from '../../shared/idle-watch.js';
import { bytesReader, bytesToCheck } from '../byte-reader.js';
import { type ByteSource, streamedSource } from '../byte-source.js';
import { type CheckRun, checkFormat } from '../check-format.js';
import type { FileFacts } from '../facts.js';
import { WHOLE_VALIDATION_MAX } from '../limits.js';
import { abortStoreUpload, endGoneUpload, isEndedBySight } from './claims.js';
import { type UploadContext, isLarge } from './context.js';
import { holdingBody } from './body-budget.js';
import { withWayOut } from './catalog-files.js';
import { completionTurns } from './completion-turns.js';
import type { DeclaredFile, Refusal } from './declared.js';
import type { DiskHold } from './disk-reservations.js';
import type { Unaccepted } from './batch-answers.js';
import { startCheck, startNewCheck, stateOf } from './large-state.js';
import { noteEnded } from './open-uploads.js';
import { UploadProblem, sessionConflict } from './problems.js';
import { writeReceipt } from './receipts.js';
import { endedProblem, fileOfSession, openSessionOf, sessionOf } from './session-state.js';
import { holdingScratch } from './scratch-space.js';
import { type UploadSessionRecord, nextPartOf, partCountOf, readSession, updateSession } from './sessions.js';
import { type SpoolReaders, SpoolRemoved, holdSpooled, removeSpool, spoolReaders } from './spool.js';
import { sessionDir } from './spool-files.js';
import { inStepTime } from './step-time.js';
import type { Stored } from './store-json.js';
import { storedState } from './stored.js';

/** How a stored file stands: accepted (`present`), or a large one without a receipt of its whole check. */
export type StoredAs = { status: 'present' } | Unaccepted;

/** A completed upload: the file is stored; `created` when this upload wrote it. */
export type Completed = StoredAs & { created: boolean };

const HASH_MISMATCH: Refusal = {
  code: 'UPLOAD_HASH_MISMATCH',
  message: 'The uploaded file does not have the declared SHA-256; nothing was stored.',
};

/** What the check of an uploaded file found: why it is refused, or the facts its bytes fix (none for most formats). */
type Found = { problem: Refusal } | { problem: null; facts: FileFacts | undefined };

// The format's check over what it reads of the file: its first bytes, or all of them. `source` is the whole file where
// it is at hand: null on the multipart path, whose formats are checked by their head (context.ts modeOf).
async function checkUploaded(
  file: DeclaredFile,
  loaded: Uint8Array,
  source: ByteSource | null,
  run?: CheckRun,
): Promise<Found> {
  const named = { format: file.format, label: 'The uploaded file' };
  const checked = await checkFormat(named, bytesReader(loaded, file.bytes), source, run);
  if (checked.ok) return { problem: null, facts: checked.facts };
  return { problem: withWayOut(file, { code: checked.code, message: checked.message }) };
}

const SETTLE_ATTEMPTS = 4;

// The parts a completion judged: their numbers, hashes and store parts, and the store upload.
const partsOf = (session: UploadSessionRecord): string =>
  JSON.stringify([session.storeUploadId ?? null, session.parts.map((part) => [part.n, part.sha256, part.storePart])]);

/**
 * Writes a session's final state over the token read. When another request changed it meanwhile, it is read again:
 * already ended, it stays as that request left it; still open with the parts this completion judged, the state is
 * written over the new token; open with other parts (a rollback and new parts), what was judged no longer holds and
 * the request answers a conflict. Answers the state the session ends in.
 */
async function settleSession(
  context: UploadContext,
  current: Stored<UploadSessionRecord>,
  change: Partial<UploadSessionRecord>,
  { fenced = true, over = () => false }: SettleOptions = {},
) {
  const { store } = context.site;
  const judged = partsOf(current.value);
  let at = current;
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
    const written = await updateSession(store, at, change, context.settings.now());
    if (written) return written.value;
    const again = await readSession(store, at.value.id);
    if (again === null) return at.value;
    if (again.value.state !== 'open' && !over(again.value)) return again.value;
    if (fenced && partsOf(again.value) !== judged) throw sessionConflict(nextPartOf(again.value));
    at = again;
  }
  throw sessionConflict();
}

/**
 * `fenced`: a change of the judged parts meanwhile is a conflict. `over`: an ended state the change is written over
 * (else an ended session stays as it was left).
 */
interface SettleOptions {
  fenced?: boolean;
  over?: (session: UploadSessionRecord) => boolean;
}

// What a completion judged of the session, written back with `complete`: a process without the spooled parts may
// have rolled the record back meanwhile, but the object it judged is stored, so the record says so again.
const judgedParts = ({ parts, storeUploadId, storePartsUsed, hash, digest, head }: UploadSessionRecord) => ({
  parts,
  storeUploadId,
  storePartsUsed,
  hash,
  digest,
  head,
});

// Ends a session whose file is refused: marked refused, then its store upload and spooled parts dropped.
async function refuseSession(context: UploadContext, current: Stored<UploadSessionRecord>, problem: Refusal) {
  const settled = await settleSession(context, current, { state: 'refused', outcome: problem });
  if (settled.state !== 'refused') return endedProblem(settled);
  await abortStoreUpload(context, current.value);
  await removeSpool(context.site, current.value.id);
  return new UploadProblem(422, problem.code, problem.message);
}

// The object is visible and checked, so the file is stored, whatever the session's own state ends as: complete (with
// the parts that were judged, also over a rollback, or over an end by a request that saw the file stored or the store
// upload gone, that came meanwhile), or as an abort or takeover that came first left it (that request's own answer
// already told its caller). Its spooled parts are no longer needed either way.
async function markComplete(
  context: UploadContext,
  current: Stored<UploadSessionRecord>,
  completed: Completed,
): Promise<Completed> {
  const complete = { ...judgedParts(current.value), state: 'complete' as const, outcome: undefined };
  await settleSession(context, current, complete, { fenced: false, over: isEndedBySight });
  await removeSpool(context.site, current.value.id);
  return completed;
}

// An object already under the key (an earlier completion of this session, or another upload of the file).
// Another object under the key that is not this file (other bytes, or not of its format) is final for this session:
// it is refused, and its store upload and spooled parts are dropped. A store failure stays an error to ask again.
// Null: there is no object. It only looks: no check is started.
async function findStored(context: UploadContext, file: DeclaredFile, current: Stored<UploadSessionRecord>) {
  const found = await storedState(context.site.store, file, context.settings.verifyExisting, context.run);
  if (found.status === 'missing') return null;
  if (found.status !== 'refused') return found;
  throw await refuseStored(context, current, found.refusal);
}

/** The refusal of an object that is stored already: it ends the session, and is a conflict to its client. */
async function refuseStored(context: UploadContext, current: Stored<UploadSessionRecord>, refusal: Refusal) {
  const refused = await refuseSession(context, current, refusal);
  return new UploadProblem(409, refused.code, refused.message);
}

// The same, and the answer of the completion that relies on it: the check of a large file without a receipt starts
// here, so a completion asks this once.
async function alreadyStored(
  context: UploadContext,
  file: DeclaredFile,
  current: Stored<UploadSessionRecord>,
): Promise<StoredAs | null> {
  const found = await findStored(context, file, current);
  if (found?.status !== 'unverified') return found;
  const answer = startCheck(context, file);
  if (answer.status === 'refused') throw await refuseStored(context, current, answer);
  return answer;
}

// The store's completion, or, when it failed, what it may have done: a concurrent completion of this session
// consumed the store upload (NoSuchUpload) and stored the file, which counts like this one's own.
async function completeAtStore(
  context: UploadContext,
  file: DeclaredFile,
  current: Stored<UploadSessionRecord>,
  parts: StoredPart[],
) {
  const { store } = context.site;
  const session = current.value;
  if (!hasMultipart(store) || session.storeUploadId === undefined) throw new Error(`upload ${session.id}: no upload`);
  try {
    return await store.completeMultipartCreateOnly(session.key, session.storeUploadId, parts);
  } catch (error) {
    if (await findStored(context, file, current)) return { status: 'exists' } as const;
    if (error instanceof MultipartUploadGone) throw await endGoneUpload(context, current);
    throw error;
  }
}

// What refuses a multipart upload before its parts are joined: another digest, or a head its format refuses. A large
// indexed file is checked whole after it is stored, so only its digest counts here.
async function multipartProblem(context: UploadContext, file: DeclaredFile, session: UploadSessionRecord) {
  if (session.digest !== file.sha256) return HASH_MISMATCH;
  if (isLarge(file, context.run)) return null;
  const head = Buffer.from(session.head ?? '', 'base64');
  return (await checkUploaded(file, head.subarray(0, bytesToCheck(file.format, file.bytes)), null)).problem;
}

// The object this completion wrote: its receipt follows, except for a large file, which nobody has checked yet.
async function acceptCreated(context: UploadContext, file: DeclaredFile): Promise<Completed> {
  if (isLarge(file, context.run)) return { ...startNewCheck(context, file), created: true };
  await writeReceipt(context.site.store, file);
  return { status: 'present', created: true };
}

async function completeMultipart(context: UploadContext, file: DeclaredFile, current: Stored<UploadSessionRecord>) {
  const session = current.value;
  const problem = await multipartProblem(context, file, session);
  if (problem) throw await refuseSession(context, current, problem);
  const parts = session.parts.map(({ n, storePart, token }) => ({
    partNumber: storePart ?? n,
    token: token as string,
  }));
  const done = await completeAtStore(context, file, current, parts);
  if (done.status === 'created') {
    const completed = await markComplete(context, current, await acceptCreated(context, file));
    await noteEnded(context.site.store, session.id);
    return completed;
  }
  // Another upload of the file came first: its object is checked like any existing one before it is relied on.
  await abortStoreUpload(context, session);
  const stored = await alreadyStored(context, file, current);
  if (stored === null) throw new Error(`upload ${session.id}: "exists", no object`);
  return markComplete(context, current, { ...stored, created: false });
}

// The spooled file hashed, and what its format's check reads of it kept.
async function readSpooled(file: DeclaredFile, session: UploadSessionRecord, readers: SpoolReaders) {
  const needed = bytesToCheck(file.format, file.bytes);
  if (needed > WHOLE_VALIDATION_MAX) throw new Error(`upload ${session.id}: a check would read ${needed} bytes`);
  const hash = createHash('sha256');
  const kept = Buffer.alloc(needed);
  let at = 0;
  for await (const piece of readers.stream()) {
    hash.update(piece);
    if (at < needed) kept.set(piece.subarray(0, needed - at), at);
    at += piece.byteLength;
  }
  return { sha256: hash.digest('hex'), bytes: at, kept };
}

// One completion of the session at a time: one that waited finds the parts gone and the file stored. All that one holds
// (the turn, its pins, the budget, the disk) it gives back when its time is over.
const completeSpooled = (context: UploadContext, file: DeclaredFile, current: Stored<UploadSessionRecord>) =>
  completionTurns.request(sessionDir(context.site, current.value.id), context.run?.signal, () =>
    inStepTime(context, file, (timed, ends) => completeFromSpool(timed, { file, current }, ends)),
  );

/** What a spooled completion works on. */
interface SpooledUpload {
  file: DeclaredFile;
  current: Stored<UploadSessionRecord>;
}

// The spooled parts are pinned while they are read, until every file read is closed, so nothing in this process
// unlinks them meanwhile (spool.ts).
async function completeFromSpool(context: UploadContext, upload: SpooledUpload, ends: AbortSignal): Promise<Completed> {
  const { file, current } = upload;
  const readers = spoolReaders(context.site, current.value);
  let release = () => {};
  // A copy that is given up gets no more bytes, so the store never has it whole and the disk is not filled further.
  ends.addEventListener('abort', () => void readers.closeAll(), { once: true });
  const copy = (hold: DiskHold) => unlessAborted(spoolToStore(context, upload, { readers, hold, ends }), ends);
  try {
    release = await holdSpooled(context.site, current.value, context.run?.signal);
    ends.throwIfAborted();
    return await holdingBody(context.bodies, bytesToCheck(file.format, file.bytes), () =>
      holdingScratch(context, { session: current.value, file }, copy),
    );
  } catch (error) {
    ends.throwIfAborted();
    // A concurrent completion of this session stored the file and removed the spooled parts first.
    if (error instanceof UploadProblem) throw error;
    const stored = await alreadyStored(context, file, current);
    if (stored !== null) return markComplete(context, current, { ...stored, created: false });
    throw error instanceof SpoolRemoved ? sessionConflict() : error;
  } finally {
    await readers.closeAll();
    release();
  }
}

// The spooled file checked whole, then streamed to the store create-only; its receipt after it.
async function spoolToStore(
  context: UploadContext,
  { file, current }: SpooledUpload,
  { readers, hold, ends }: { readers: SpoolReaders; hold: DiskHold; ends: AbortSignal },
) {
  const read = await readSpooled(file, current.value, readers);
  const isDeclared = read.bytes === file.bytes && read.sha256 === file.sha256;
  const source = streamedSource(file.bytes, readers.range);
  const found: Found = isDeclared
    ? await checkUploaded(file, read.kept, source, context.run)
    : { problem: HASH_MISMATCH };
  ends.throwIfAborted();
  if (found.problem) throw await refuseSession(context, current, found.problem);
  const declared = { bytes: file.bytes, sha256: file.sha256, contentType: file.format.contentType };
  const store = context.site.store;
  const open = () => {
    hold.copyBegins();
    return readers.stream();
  };
  const written = await putImmutableStream(store, file.key, open, { ...declared, onWritten: hold.copyWrote });
  ends.throwIfAborted();
  await writeReceipt(store, file, found.facts);
  ends.throwIfAborted();
  return markComplete(context, current, { status: 'present', created: written.created });
}

/**
 * The session's file under the site's settings now; a file the site no longer takes (its kind, its limit) ends the
 * session as refused, its store upload and spooled parts dropped, so it holds no claim and no store upload.
 */
async function fileOrRefuse(context: UploadContext, current: Stored<UploadSessionRecord>): Promise<DeclaredFile> {
  try {
    return fileOfSession(context, current.value);
  } catch (error) {
    if (!(error instanceof UploadProblem) || error.status !== 422) throw error;
    throw await refuseSession(context, current, { code: error.code, message: error.message });
  }
}

/**
 * A session with every part whose file is stored already (this session's completion that died before it was
 * recorded, on any server process, or another upload of the file): completed without its parts.
 */
async function completedBefore(context: UploadContext, found: Stored<UploadSessionRecord>) {
  if (found.value.parts.length !== partCountOf(found.value)) return null;
  const file = await fileOrRefuse(context, found);
  const stored = await alreadyStored(context, file, found);
  if (stored === null) return null;
  await abortStoreUpload(context, found.value);
  return markComplete(context, found, { ...stored, created: false });
}

const OBJECT_GONE = new UploadProblem(
  409,
  'UPLOAD_OBJECT_MISSING',
  'The upload was completed, but its file is not in the store; upload it again (report it to the operator).',
);

// A session completed earlier: stored again only when its object is (checked like any stored object).
async function completedEarlier(context: UploadContext, found: Stored<UploadSessionRecord>): Promise<Completed> {
  const file = fileOfSession(context, found.value);
  const state = await stateOf(context, file);
  if (state.status === 'refused') throw new UploadProblem(409, state.refusal.code, state.refusal.message);
  if (state.status === 'missing') throw OBJECT_GONE;
  return { ...state, created: false };
}

/** The session read again: open as this server holds it, or completed by another request meanwhile. */
type Reread = { open: Stored<UploadSessionRecord> } | { completed: Completed };

// The open session as this server holds it; one another request completed meanwhile answers as completed.
async function openOrCompleted(context: UploadContext, id: string): Promise<Reread> {
  try {
    return { open: await openSessionOf(context, id) };
  } catch (error) {
    if (!(error instanceof UploadProblem)) throw error;
    const now = await sessionOf(context, id); // completed meanwhile (a conflict, or a completed session found)
    if (now.value.state !== 'complete') throw error;
    return { completed: await completedEarlier(context, now) };
  }
}

/** Completes the session's upload; answers that the file is stored. */
export async function completeUpload(context: UploadContext, id: string): Promise<Completed> {
  const found = await sessionOf(context, id);
  if (found.value.state === 'complete') return completedEarlier(context, found);
  if (found.value.state !== 'open') throw endedProblem(found.value);
  const before = await completedBefore(context, found);
  if (before) return before;
  const reread = await openOrCompleted(context, id);
  if ('completed' in reread) return reread.completed;
  const current = reread.open;
  const nextPart = nextPartOf(current.value);
  if (current.value.parts.length !== partCountOf(current.value)) {
    throw new UploadProblem(409, 'UPLOAD_INCOMPLETE', `Send part ${nextPart} first.`, { nextPart });
  }
  const file = await fileOrRefuse(context, current);
  const complete = current.value.mode === 'multipart' ? completeMultipart : completeSpooled;
  return complete(context, file, current);
}
