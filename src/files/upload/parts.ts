// One part of a session (file-layer §6.2): `PUT <session>/parts/<n>` with `X-Part-Sha256`, in order. On the multipart
// path the body streams to the store's multipart upload, held to the declared size and SHA-256 (no part with other
// bytes is ever complete at the store), and feeds the running SHA-256 of the whole file, whose state goes into the
// session record with the part's token. On the spool path the body goes to this server's scratch disk (spool.ts).
// The record is changed over the token read, so of two requests for one part only one counts.
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';

import { type MultipartStore, MultipartUploadGone, hasMultipart } from '@foliwake/versioned-repository/store';

import { ResumableSha256 } from '../../shared/resumable-sha256.js';
import type { Store } from '../../store/types.js';
import { bytesToCheck, isCheckedWhole } from '../byte-reader.js';
import type { UploadContext } from './context.js';
import type { DeclaredFile } from './declared.js';
import { endGoneUpload, retireSession } from './claims.js';
import { dropNameless, noteNameless, noteOpen } from './open-uploads.js';
import { UploadProblem, sessionConflict } from './problems.js';
import { holdingScratch } from './scratch-space.js';
import { fileOfSession, openSessionOf } from './session-state.js';
import {
  type ReceivedPart,
  type UploadSessionRecord,
  nextPartOf,
  partCountOf,
  partSizeOf,
  readSession,
  updateSession,
} from './sessions.js';
import { PartMismatch, SpoolFull, SpoolRemoved, spoolBudgetOf, spoolPart } from './spool.js';
import type { Stored } from './store-json.js';

/** A part as the request declares it. */
export interface DeclaredPart {
  n: number;
  bytes: number;
  sha256: string;
}

const SPOOL_FULL = new UploadProblem(
  409,
  'SPOOL_FULL',
  'Other attempts at this upload fill its scratch space; try later.',
);

const partRejected = (why: string) =>
  new UploadProblem(422, 'PART_REJECTED', `The part was not stored: ${why}. Send it again.`);

// The part must be the one the session expects, with the size its place in the file gives it.
function checkPlace(session: UploadSessionRecord, part: DeclaredPart): 'new' | 'repeat' {
  const count = partCountOf(session);
  if (!Number.isSafeInteger(part.n) || part.n < 1 || part.n > count) {
    throw new UploadProblem(400, 'PART_NUMBER_INVALID', `Parts are numbered 1 to ${count}.`);
  }
  const size = partSizeOf(session, part.n);
  if (part.bytes !== size) throw new UploadProblem(400, 'PART_SIZE_INVALID', `Part ${part.n} has ${size} bytes.`);
  const received = session.parts.find((each) => each.n === part.n);
  if (received && received.sha256 === part.sha256) return 'repeat';
  const nextPart = nextPartOf(session);
  if (part.n !== nextPart) {
    throw new UploadProblem(409, 'PART_OUT_OF_ORDER', `Parts are sent in order; send part ${nextPart}.`, { nextPart });
  }
  return 'new';
}

/** S3 numbers the parts of one upload 1 to 10,000. */
export const MAX_STORE_PARTS = 10_000;

const TOO_MANY_ATTEMPTS = {
  code: 'UPLOAD_TOO_MANY_ATTEMPTS',
  message: 'Too many parts were sent again; ask the batch check again to start the upload anew.',
};

/**
 * A store part number of its own for this attempt, reserved in the record before any byte goes to the store (and the
 * store's multipart upload begun with the first). Two attempts at one part never write the same store part, so the
 * bytes of the attempt the record keeps are the bytes the completion joins, whatever a store does with a part number
 * written twice (test/store/multipart-conformance.js M3). Numbers rise with time, as S3 wants them.
 */
async function reserveStorePart(
  context: UploadContext,
  store: Store & MultipartStore,
  current: Stored<UploadSessionRecord>,
) {
  const { storeUploadId } = current.value;
  const storePart = (current.value.storePartsUsed ?? 0) + 1;
  if (storePart > MAX_STORE_PARTS) {
    await retireSession(context, current, TOO_MANY_ATTEMPTS); // ended: the next batch check begins a new one
    throw new UploadProblem(410, TOO_MANY_ATTEMPTS.code, TOO_MANY_ATTEMPTS.message);
  }
  const uploadId = storeUploadId ?? (await beginStoreUpload(context, store, current.value));
  const change = { storeUploadId: uploadId, storePartsUsed: storePart };
  const isNew = storeUploadId === undefined;
  const reserved = await updateSession(store, current, change, context.settings.now()).catch(async (error) => {
    if (isNew) await noteNameless(store, current.value, uploadId); // the session may name it or not
    throw error;
  });
  if (reserved) return { reserved, uploadId, storePart };
  if (isNew) await dropNameless(store, current.value, uploadId);
  throw sessionConflict(); // another request changed the session first
}

/** The store's multipart upload of a session, written down before it is begun (open-uploads.ts). */
async function beginStoreUpload(context: UploadContext, store: Store & MultipartStore, session: UploadSessionRecord) {
  const { contentType } = fileOfSession(context, session).format;
  await noteOpen(store, session);
  return (await store.createMultipart(session.key, { contentType })).uploadId;
}

/** What passes through a part: counted and hashed on its own, fed to the running hash, its first bytes kept. */
class PartObserver {
  readonly own = createHash('sha256');
  bytes = 0;
  head: Buffer[] = [];
  private headLeft: number;

  constructor(
    readonly running: ResumableSha256,
    headBytes: number,
  ) {
    this.headLeft = headBytes;
  }

  take(chunk: Buffer): void {
    this.bytes += chunk.byteLength;
    this.own.update(chunk);
    this.running.update(chunk);
    if (this.headLeft <= 0) return;
    const kept = chunk.subarray(0, this.headLeft);
    this.head.push(Buffer.from(kept));
    this.headLeft -= kept.byteLength;
  }

  /** The body as the store reads it; a body that breaks (the client went away) fails that stream too. */
  stream(body: Readable): ReadableStream<Uint8Array> {
    const observed = new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        this.take(chunk);
        done(null, chunk);
      },
    });
    // A body that breaks fails `observed`, so the store's reader sees it. Not the other way round: a store that stops
    // reading leaves the request alive, so its refusal is still answered (the rest of the body is drained).
    body.on('error', (error) => observed.destroy(error));
    body.on('aborted', () => observed.destroy(new Error('the client went away')));
    body.pipe(observed);
    return Readable.toWeb(observed) as ReadableStream<Uint8Array>;
  }
}

// The running hash before this part: the saved state must cover exactly the parts received.
function runningHashOf(session: UploadSessionRecord): ResumableSha256 {
  const running = new ResumableSha256(session.hash);
  const received = session.parts.reduce((sum, part) => sum + part.bytes, 0);
  if (running.bytes !== received) throw new Error(`upload ${session.id}: its hash state does not cover its parts`);
  return running;
}

// The record after a part stored at the store: the part, the running hash (or the digest after the last), the head.
function afterMultipartPart(
  session: UploadSessionRecord,
  part: DeclaredPart & { storePart: number },
  token: string,
  seen: PartObserver,
) {
  const isLast = part.n === partCountOf(session);
  const parts: ReceivedPart[] = [...session.parts, { ...part, token }];
  const hashed = isLast ? { hash: undefined, digest: seen.running.hex() } : { hash: seen.running.save() };
  const head = part.n === 1 && seen.head.length > 0 ? { head: Buffer.concat(seen.head).toString('base64') } : {};
  return { parts, ...hashed, ...head };
}

// The body's own fault (a part with other bytes), told apart from the store's: the part is sent again.
function partFailure(error: unknown, part: DeclaredPart, seen: PartObserver): unknown {
  if (seen.bytes === part.bytes && seen.own.digest('hex') !== part.sha256) {
    return partRejected('it does not have the SHA-256 in X-Part-Sha256');
  }
  return error;
}

async function receiveMultipart(
  context: UploadContext,
  file: DeclaredFile,
  current: Stored<UploadSessionRecord>,
  part: DeclaredPart,
  body: Readable,
) {
  const store = context.site.store;
  if (!hasMultipart(store)) throw new UploadProblem(409, 'UPLOAD_STORE_CHANGED', 'The store changed; start again.');
  const { reserved, uploadId, storePart } = await reserveStorePart(context, store, current);
  const session = reserved.value;
  const headBytes = part.n === 1 && file.format.validate === 'head' ? bytesToCheck(file.format, file.bytes) : 0;
  const seen = new PartObserver(runningHashOf(session), headBytes);
  const declared = { bytes: part.bytes, sha256: part.sha256 };
  const stored = await store
    .putPart(session.key, uploadId, storePart, seen.stream(body), declared)
    .catch(async (error) => {
      if (error instanceof MultipartUploadGone) throw await endGoneUpload(context, reserved);
      throw partFailure(error, part, seen);
    });
  return { current: reserved, change: afterMultipartPart(session, { ...part, storePart }, stored.token, seen) };
}

async function receiveSpooled(
  context: UploadContext,
  file: DeclaredFile,
  current: Stored<UploadSessionRecord>,
  part: DeclaredPart,
  body: Readable,
) {
  const budget = spoolBudgetOf(current.value, isCheckedWhole(file.format));
  const session = current.value;
  try {
    const spool = () => spoolPart(context.site, session, part, body, budget, context.run?.signal);
    const spooled = await holdingScratch(context, { session, file }, spool);
    return { current, change: { parts: [...current.value.parts, { ...part }] }, release: spooled.release };
  } catch (error) {
    if (error instanceof PartMismatch) throw partRejected(error.message);
    if (error instanceof SpoolFull) throw SPOOL_FULL;
    if (error instanceof SpoolRemoved) throw sessionConflict(); // the session ended meanwhile
    throw error;
  }
}

// Another request changed the session first: the conflict names the part the session expects now. On the spool path
// what this attempt left is not needed, and goes with the session's next count (spool.ts prune).
async function lostAttempt(context: UploadContext, id: string) {
  const now = await readSession(context.site.store, id);
  return sessionConflict(now ? nextPartOf(now.value) : undefined);
}

// The part recorded over the token the session was read with; a spooled part is let go after, either way.
async function recordPart(context: UploadContext, id: string, received: ReceivedChange) {
  try {
    const updated = await updateSession(context.site.store, received.current, received.change, context.settings.now());
    if (!updated) throw await lostAttempt(context, id);
    return { nextPart: nextPartOf(updated.value) };
  } finally {
    received.release?.();
  }
}

/** What a received part changes in its session, and, on the spool path, how to let its file go. */
interface ReceivedChange {
  current: Stored<UploadSessionRecord>;
  change: Partial<UploadSessionRecord>;
  release?: () => void;
}

/** Receives one part; answers the part the session expects next. */
export async function receivePart(context: UploadContext, id: string, part: DeclaredPart, body: Readable) {
  const current = await openSessionOf(context, id);
  const file = fileOfSession(context, current.value); // the site's settings now, also for a repeated part
  if (checkPlace(current.value, part) === 'repeat') return { nextPart: nextPartOf(current.value) };
  const received: ReceivedChange =
    current.value.mode === 'multipart'
      ? await receiveMultipart(context, file, current, part, body)
      : await receiveSpooled(context, file, current, part, body);
  return recordPart(context, id, received);
}
