// `POST <session>/complete` (file-layer §6.2): the object becomes visible only when the whole file has the declared
// size and SHA-256 and passed its format's check. Multipart: the running hash's digest and the head kept from the
// first part are checked, then CompleteMultipartUpload create-only; otherwise the store upload is aborted. Spool:
// the spooled parts are read once to hash and check them (a `whole` format in memory, at most WHOLE_VALIDATION_MAX),
// then streamed to the store create-only (putStreamCreateOnly holds them to the size and SHA-256 once more). An
// object that is already there (another upload of the same file won) is checked like any stored object (stored.ts)
// and answers `present`. The receipt is written after the object; the session is marked complete last, so a
// completion that died half-way is asked again, on any server process: a session with every part whose object
// exists completes without its parts.
import { createHash } from 'node:crypto';

import { hasMultipart, putImmutableStream } from '@foliwake/versioned-repository/store';

import { bytesReader, bytesToCheck } from '../byte-reader.js';
import { WHOLE_VALIDATION_MAX } from '../limits.js';
import { abortStoreUpload } from './claims.js';
import type { UploadContext } from './context.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { UploadProblem, sessionConflict } from './problems.js';
import { writeReceipt } from './receipts.js';
import { endedProblem, fileOfSession, openSessionOf, sessionOf } from './session-state.js';
import { type UploadSessionRecord, nextPartOf, partCountOf, readSession, updateSession } from './sessions.js';
import { removeSpool, spooledStream } from './spool.js';
import type { Stored } from './store-json.js';
import { storedState } from './stored.js';

/** A completed upload: the file is stored; `created` when this upload wrote it. */
export interface Completed {
  status: 'present';
  created: boolean;
}

const HASH_MISMATCH: Refusal = {
  code: 'UPLOAD_HASH_MISMATCH',
  message: 'The uploaded file does not have the declared SHA-256; nothing was stored.',
};

// The format's check over what it reads of the file: its first bytes, or all of them.
function formatProblem(file: DeclaredFile, loaded: Uint8Array): Refusal | null {
  const checked = file.format.check(bytesReader(loaded, file.bytes), 'The uploaded file');
  return checked.ok ? null : { code: checked.code, message: checked.message };
}

const SETTLE_ATTEMPTS = 4;

/**
 * Writes a session's final state over the token read. When another request changed it meanwhile, it is read again:
 * still open, the state is written over the new token; already ended, it stays as that request left it. Answers the
 * state the session ends in.
 */
async function settleSession(context: UploadContext, current: Stored<UploadSessionRecord>, change: SessionEnd) {
  const { store } = context.site;
  let at = current;
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
    const written = await updateSession(store, at, change, context.settings.now());
    if (written) return written.value;
    const again = await readSession(store, at.value.id);
    if (again === null || again.value.state !== 'open') return again?.value ?? at.value;
    at = again;
  }
  throw sessionConflict();
}

type SessionEnd = Pick<UploadSessionRecord, 'state' | 'outcome'>;

// Ends a session whose file is refused: marked refused, then its store upload and spooled parts dropped.
async function refuseSession(context: UploadContext, current: Stored<UploadSessionRecord>, problem: Refusal) {
  const settled = await settleSession(context, current, { state: 'refused', outcome: problem });
  if (settled.state !== 'refused') return endedProblem(settled);
  await abortStoreUpload(context, current.value);
  await removeSpool(context.site, current.value.id);
  return new UploadProblem(422, problem.code, problem.message);
}

// The object is visible: the session is marked complete (unless another request ended it first, which changes
// nothing for the object), and its spooled parts are no longer needed.
async function markComplete(context: UploadContext, current: Stored<UploadSessionRecord>, created: boolean) {
  await settleSession(context, current, { state: 'complete' });
  await removeSpool(context.site, current.value.id);
  return { status: 'present', created } as Completed;
}

// An object already under the key (an earlier completion of this session, or another upload of the file).
async function alreadyStored(context: UploadContext, file: DeclaredFile): Promise<boolean> {
  const found = await storedState(context.site.store, file, context.settings.verifyExisting);
  if (found.status === 'refused') throw new UploadProblem(409, found.refusal.code, found.refusal.message);
  return found.status === 'present';
}

async function completeMultipart(context: UploadContext, file: DeclaredFile, current: Stored<UploadSessionRecord>) {
  const session = current.value;
  const head = Buffer.from(session.head ?? '', 'base64');
  const problem =
    session.digest !== file.sha256
      ? HASH_MISMATCH
      : formatProblem(file, head.subarray(0, bytesToCheck(file.format, file.bytes)));
  if (problem) throw await refuseSession(context, current, problem);
  const { store } = context.site;
  if (!hasMultipart(store) || session.storeUploadId === undefined)
    throw new Error(`upload ${session.id}: no store upload`);
  const parts = session.parts.map(({ n, storePart, token }) => ({
    partNumber: storePart ?? n,
    token: token as string,
  }));
  const done = await store.completeMultipartCreateOnly(session.key, session.storeUploadId, parts);
  if (done.status === 'created') {
    await writeReceipt(store, file);
    return markComplete(context, current, true);
  }
  // Another upload of the file came first: its object is checked like any existing one before it is relied on.
  await abortStoreUpload(context, session);
  if (!(await alreadyStored(context, file))) throw new Error(`upload ${session.id}: "exists" without an object`);
  return markComplete(context, current, false);
}

// The spooled file hashed, and what its format's check reads of it kept.
async function readSpooled(context: UploadContext, file: DeclaredFile, session: UploadSessionRecord) {
  const needed = bytesToCheck(file.format, file.bytes);
  if (needed > WHOLE_VALIDATION_MAX) throw new Error(`upload ${session.id}: a check would read ${needed} bytes`);
  const hash = createHash('sha256');
  const kept = Buffer.alloc(needed);
  let at = 0;
  for await (const piece of spooledStream(context.site, session)) {
    hash.update(piece);
    if (at < needed) kept.set(piece.subarray(0, needed - at), at);
    at += piece.byteLength;
  }
  return { sha256: hash.digest('hex'), bytes: at, kept };
}

async function completeSpooled(context: UploadContext, file: DeclaredFile, current: Stored<UploadSessionRecord>) {
  const session = current.value;
  const read = await readSpooled(context, file, session);
  const isDeclared = read.bytes === file.bytes && read.sha256 === file.sha256;
  const problem = isDeclared ? formatProblem(file, read.kept) : HASH_MISMATCH;
  if (problem) throw await refuseSession(context, current, problem);
  const options = { bytes: file.bytes, sha256: file.sha256, contentType: file.format.contentType };
  const store = context.site.store;
  const written = await putImmutableStream(store, file.key, () => spooledStream(context.site, session), options);
  await writeReceipt(store, file);
  return markComplete(context, current, written.created);
}

/**
 * A session with every part whose file is stored already (this session's completion that died before it was
 * recorded, on any server process, or another upload of the file): completed without its parts.
 */
async function completedBefore(context: UploadContext, found: Stored<UploadSessionRecord>) {
  if (found.value.parts.length !== partCountOf(found.value)) return null;
  const file = fileOfSession(context, found.value);
  if (!(await alreadyStored(context, file))) return null;
  await abortStoreUpload(context, found.value);
  return markComplete(context, found, false);
}

/** Completes the session's upload; answers that the file is stored. */
export async function completeUpload(context: UploadContext, id: string): Promise<Completed> {
  const found = await sessionOf(context, id);
  if (found.value.state === 'complete') return { status: 'present', created: false };
  if (found.value.state !== 'open') throw endedProblem(found.value);
  const before = await completedBefore(context, found);
  if (before) return before;
  const current = await openSessionOf(context, id);
  const nextPart = nextPartOf(current.value);
  if (current.value.parts.length !== partCountOf(current.value)) {
    throw new UploadProblem(409, 'UPLOAD_INCOMPLETE', `Send part ${nextPart} first.`, { nextPart });
  }
  const file = fileOfSession(context, current.value);
  const complete = current.value.mode === 'multipart' ? completeMultipart : completeSpooled;
  return complete(context, file, current);
}
