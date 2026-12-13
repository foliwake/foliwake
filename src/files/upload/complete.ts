// `POST <session>/complete` (file-layer §6.2): the object becomes visible only when the whole file has the declared
// size and SHA-256 and passed its format's check. Multipart: the running hash's digest and the head kept from the
// first part are checked, then CompleteMultipartUpload create-only; otherwise the store upload is aborted. Spool:
// the spooled parts are read once to hash and check them (a `whole` format in memory, at most WHOLE_VALIDATION_MAX),
// then streamed to the store create-only (putStreamCreateOnly holds them to the size and SHA-256 once more). An
// object that is already there (another upload of the same file won) answers `present` like a new one. The receipt
// is written after the object; the session is marked complete last, so a completion that died half-way is simply
// asked again.
import { createHash } from 'node:crypto';

import { putImmutableStream } from '@foliwake/versioned-repository/store';
import { hasMultipart } from '@foliwake/versioned-repository/store';

import { bytesReader, bytesToCheck } from '../byte-reader.js';
import { WHOLE_VALIDATION_MAX } from '../limits.js';
import { abortStoreUpload } from './claims.js';
import type { UploadContext } from './context.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { UploadProblem } from './problems.js';
import { writeReceipt } from './receipts.js';
import { endedProblem, fileOfSession, openSessionOf, sessionOf } from './session-state.js';
import { type UploadSessionRecord, nextPartOf, partCountOf, updateSession } from './sessions.js';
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

// Ends a session whose file is refused: marked refused, its store upload and spooled parts dropped.
async function refuseSession(context: UploadContext, current: Stored<UploadSessionRecord>, problem: Refusal) {
  await updateSession(context.site.store, current, { state: 'refused', outcome: problem }, context.settings.now());
  await abortStoreUpload(context, current.value);
  await removeSpool(context.site, current.value.id);
  return new UploadProblem(422, problem.code, problem.message);
}

// Marks the session complete; another request may have done it first, which changes nothing.
async function markComplete(context: UploadContext, current: Stored<UploadSessionRecord>, created: boolean) {
  await updateSession(context.site.store, current, { state: 'complete' }, context.settings.now());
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
  if (await alreadyStored(context, file)) {
    await abortStoreUpload(context, session);
    return markComplete(context, current, false);
  }
  if (!hasMultipart(store) || session.storeUploadId === undefined)
    throw new Error(`upload ${session.id}: no store upload`);
  const parts = session.parts.map(({ n, storePart, token }) => ({
    partNumber: storePart ?? n,
    token: token as string,
  }));
  const done = await store.completeMultipartCreateOnly(session.key, session.storeUploadId, parts);
  if (done.status === 'exists') await abortStoreUpload(context, session);
  else await writeReceipt(store, file);
  return markComplete(context, current, done.status === 'created');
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
  if (await alreadyStored(context, file)) return markComplete(context, current, false);
  const options = { bytes: file.bytes, sha256: file.sha256, contentType: file.format.contentType };
  const store = context.site.store;
  const written = await putImmutableStream(store, file.key, () => spooledStream(context.site, session), options);
  await writeReceipt(store, file);
  return markComplete(context, current, written.created);
}

/** Completes the session's upload; answers that the file is stored. */
export async function completeUpload(context: UploadContext, id: string): Promise<Completed> {
  const found = await sessionOf(context, id);
  if (found.value.state === 'complete') return { status: 'present', created: false };
  if (found.value.state !== 'open') throw endedProblem(found.value);
  const current = await openSessionOf(context, id);
  const nextPart = nextPartOf(current.value);
  if (current.value.parts.length !== partCountOf(current.value)) {
    throw new UploadProblem(409, 'UPLOAD_INCOMPLETE', `Send part ${nextPart} first.`, { nextPart });
  }
  const file = fileOfSession(context, current.value);
  const complete = current.value.mode === 'multipart' ? completeMultipart : completeSpooled;
  return complete(context, file, current);
}
