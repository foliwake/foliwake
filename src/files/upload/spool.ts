// The spool path of uploads (file-layer §6.2): parts of a `whole` format, and every part on a store without
// multipart writes, are kept on this server process's scratch disk, one file per part and content
// (`<scratch>/<session>/<n>.<sha256>.part`), until the complete file can be hashed and checked; only then is it
// written to the store, streamed, create-only. A part file is named by its own SHA-256, so an attempt the session
// record did not keep never replaces the bytes of the one it kept.
//
// The scratch folder is private to this server process (scratch-folder.ts): no other process reads, counts or
// removes anything in it, and this process touches no other's. It is a cache, not state: the session record in the
// store says which parts were received. A request that reaches another server process (or a process started again)
// finds the parts missing there, and the session goes back to the first missing part (spooledPrefix), so the client
// sends them again.
//
// THE BUDGET INVARIANT. A session's scratch budget is counted from an in-memory ledger per session folder
// (spool-ledger.ts), never from listing the folder: every byte this process may still hold there is charged, from
// before its file exists until it is unlinked and nothing holds it open. A reservation is charged in the folder's turn
// after the count admits it, and stays charged until its attempt removed its temporary file; renaming it into place
// moves the charge to the part. A part stays charged until it is unlinked, and it is never unlinked while pinned (an
// attempt that has not written the record, or a completion reading it): pruning skips pinned parts, and removing the
// folder (the session ended) dooms them, so the last one to let go unlinks them. A part is never renamed over. Pins
// are taken only in the folder's turn, after checking the part is still there, so a step in its turn sees every pin.
// A charge or a pin is let go only after every descriptor of its file is closed (close-fully.ts), never when a stream
// merely settles: a writer is awaited to 'close' before its reservation is unlinked, and a completion's readers
// (spoolReaders) before its pins are released.
// Hence: charged bytes ≥ bytes on disk (open files included) and, since only an admitted reservation adds a charge,
// charged bytes ≤ the budget of the count that admitted the last reservation.
import { createHash, randomBytes } from 'node:crypto';
import { type ReadStream, createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { WHOLE_VALIDATION_MAX } from '../limits.js';
import { closeFully } from './close-fully.js';
import type { FileSite } from './context.js';
import { type ReceivedPart, type UploadSessionRecord, readSession } from './sessions.js';
import * as ledger from './spool-ledger.js';

const READ_PIECE_BYTES = 1024 * 1024;

const UPLOAD_ID = /^up_[0-9a-f]{32}$/;

// A session's folder; only for an id this engine makes (sessions.ts checks every record it reads).
function sessionDir(site: FileSite, id: string): string {
  if (!UPLOAD_ID.test(id)) throw new Error(`not an upload session id: ${JSON.stringify(id)}`);
  return path.join(site.scratchDir, id);
}

const partName = (part: Pick<ReceivedPart, 'n' | 'sha256'>): string => `${part.n}.${part.sha256}.part`;

const partPath = (site: FileSite, id: string, part: Pick<ReceivedPart, 'n' | 'sha256'>): string =>
  path.join(sessionDir(site, id), partName(part));

/** A part that did not arrive as declared: its size or its SHA-256. */
export class PartMismatch extends Error {}

/** The session's scratch space is taken by other attempts at it. */
export class SpoolFull extends Error {}

/** The session's spooled parts were removed (it ended), or a part is no longer held. */
export class SpoolRemoved extends Error {}

/** A part as a request declares it. */
type DeclaredSpoolPart = { n: number; bytes: number; sha256: string };

/**
 * The scratch a session may take: the file and two parts (attempts in progress besides the parts the record names);
 * for a file its format checks whole, never more than WHOLE_VALIDATION_MAX (file-layer §6.2).
 */
export function spoolBudgetOf(session: UploadSessionRecord, checkedWhole: boolean): number {
  const budget = session.bytes + 2 * session.partBytes;
  return checkedWhole ? Math.min(budget, WHOLE_VALIDATION_MAX) : budget;
}

/** The bytes a session's folder charges now (the budget invariant above). */
export const chargedBytes = (site: FileSite, id: string): number => ledger.chargedIn(sessionDir(site, id));

const attemptName = (part: DeclaredSpoolPart): string =>
  `${part.n}.${part.sha256}.${randomBytes(6).toString('hex')}.${part.bytes}.tmp`;

const isPartName = (name: string): boolean => name.endsWith('.part');

// A file's size, or null when it does not exist. Any other failure is an error.
async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// Whether the folder holds the part: charged, not doomed, and on disk with its size.
async function isHeld(dir: string, part: DeclaredSpoolPart): Promise<boolean> {
  const name = partName(part);
  const file = path.join(dir, name);
  if (ledger.chargeOf(dir, name) !== part.bytes || ledger.isDoomed(file)) return false;
  return (await sizeOf(file)) === part.bytes;
}

// The part files the session record names now, read from the store.
async function namedParts(site: FileSite, id: string): Promise<Set<string>> {
  const found = await readSession(site.store, id);
  return new Set((found?.value.parts ?? []).map(partName));
}

// Unlinks a charged file, then lets its charge go (a failed unlink keeps it charged).
async function unlinkCharged(dir: string, name: string): Promise<void> {
  await rm(path.join(dir, name), { force: true });
  ledger.discharge(dir, name);
}

/**
 * In the session's turn: unlinks the parts nothing needs (not named by the record, not pinned) and answers the
 * bytes the folder charges. The pins are read before the record: no pin is taken outside a turn, and an attempt lets
 * its part go only after it wrote the record, so a part not pinned then is named by the record read after, or unused.
 */
async function prune(site: FileSite, id: string): Promise<number> {
  const dir = sessionDir(site, id);
  const inUse = ledger.pinnedIn(dir);
  const named = await namedParts(site, id);
  for (const name of ledger.chargedNames(dir)) {
    const unused = isPartName(name) && !named.has(name) && !inUse.has(path.join(dir, name));
    if (unused) await unlinkCharged(dir, name);
  }
  return ledger.chargedIn(dir);
}

/** Unlinks what the session no longer needs (see prune); answers the bytes its folder charges. */
export function pruneSpool(site: FileSite, id: string): Promise<number> {
  return ledger.inTurn(sessionDir(site, id), () => prune(site, id));
}

// In the session's turn: charges and creates the attempt's temporary file, then counts; over the budget (or a count
// that failed), the reservation is given back.
async function reserve(site: FileSite, id: string, part: DeclaredSpoolPart, budget: number): Promise<string> {
  const dir = sessionDir(site, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  ledger.unmarkRemoved(dir);
  const temporary = path.join(dir, attemptName(part));
  ledger.charge(dir, path.basename(temporary), part.bytes);
  try {
    await writeFile(temporary, '', { flag: 'wx', mode: 0o600 });
    if ((await prune(site, id)) > budget) throw new SpoolFull(`upload ${id}: its scratch space is taken`);
    return temporary;
  } catch (error) {
    await unlinkCharged(dir, path.basename(temporary));
    throw error;
  }
}

/** What an attempt is held to: the session's scratch budget, and the signal that its folder was removed. */
interface AttemptLimits {
  budget: number;
  signal: AbortSignal;
}

/** An attempt begun: its part pinned, and its reservation, or null when the folder holds the part already. */
interface Begun {
  release(): void;
  temporary: string | null;
}

// In the session's turn: pins the part, then reserves scratch for it unless the folder holds it already (kept before
// a rollback elsewhere: a part file is named by its SHA-256 and was kept only with its declared size).
async function begin(site: FileSite, id: string, part: DeclaredSpoolPart, limits: AttemptLimits): Promise<Begun> {
  if (limits.signal.aborted) throw new SpoolRemoved('the spooled parts were removed');
  const dir = sessionDir(site, id);
  const release = ledger.pin([path.join(dir, partName(part))], unlinkWhenFree);
  try {
    const temporary = (await isHeld(dir, part)) ? null : await reserve(site, id, part, limits.budget);
    return { release, temporary };
  } catch (error) {
    release();
    throw error;
  }
}

// Counts and hashes what passes on.
function hashing(seen: { bytes: number; hash: ReturnType<typeof createHash> }) {
  return async function* (source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      seen.bytes += chunk.byteLength;
      seen.hash.update(chunk);
      yield chunk;
    }
  };
}

// A part body read whole: held to its declared size and SHA-256.
function checkSeen(part: DeclaredSpoolPart, seen: { bytes: number; hash: ReturnType<typeof createHash> }) {
  if (seen.bytes !== part.bytes) throw new PartMismatch(`part ${part.n} has ${seen.bytes} of ${part.bytes} bytes`);
  if (seen.hash.digest('hex') !== part.sha256) throw new PartMismatch(`part ${part.n} has another SHA-256`);
}

// Reads a part body this folder holds already, held to its declared size and SHA-256 like any other; writes nothing.
async function checkWithoutWriting(part: DeclaredSpoolPart, body: Readable, signal: AbortSignal): Promise<void> {
  const seen = { bytes: 0, hash: createHash('sha256') };
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  await pipeline(body, hashing(seen), nowhere, { signal });
  checkSeen(part, seen);
}

// Writes the body into its reservation, opened without creating it (`r+`); answers once its descriptor is closed,
// also when the body failed. Kept only with the declared size and SHA-256.
async function writeReserved(temporary: string, part: DeclaredSpoolPart, body: Readable, signal: AbortSignal) {
  const seen = { bytes: 0, hash: createHash('sha256') };
  const reserved = createWriteStream(temporary, { flags: 'r+', mode: 0o600 });
  try {
    await pipeline(body, hashing(seen), reserved, { signal });
  } finally {
    await closeFully(reserved);
  }
  checkSeen(part, seen);
}

// In the session's turn: the checked part renamed into place, its charge moved from the reservation to the part. A
// part already held (another attempt at the same bytes came first) is kept, never renamed over: a reader may hold it
// open. The copy goes with the attempt (writeAndPlace).
async function putInPlace(dir: string, temporary: string, part: DeclaredSpoolPart, signal: AbortSignal) {
  const file = path.join(dir, partName(part));
  if (signal.aborted || ledger.isDoomed(file)) throw new SpoolRemoved('the spooled parts were removed');
  if (await isHeld(dir, part)) return;
  await rename(temporary, file);
  ledger.discharge(dir, path.basename(temporary));
  ledger.charge(dir, partName(part), part.bytes);
}

// The body written into the reservation and put in place; the reservation is given back in any case.
async function writeAndPlace(
  dir: string,
  temporary: string,
  part: DeclaredSpoolPart,
  body: Readable,
  signal: AbortSignal,
) {
  try {
    await writeReserved(temporary, part, body, signal);
    await ledger.inTurn(dir, () => putInPlace(dir, temporary, part, signal));
  } finally {
    await unlinkCharged(dir, path.basename(temporary));
    await settle(dir);
  }
}

// The part checked against what the folder holds, or written there; answers how to let the part go.
async function writeOrCheck(
  site: FileSite,
  session: UploadSessionRecord,
  part: DeclaredSpoolPart,
  body: Readable,
  limits: AttemptLimits,
): Promise<() => void> {
  const dir = sessionDir(site, session.id);
  const begun = await ledger.inTurn(dir, () => begin(site, session.id, part, limits));
  try {
    if (begun.temporary === null) await checkWithoutWriting(part, body, limits.signal);
    else await writeAndPlace(dir, begun.temporary, part, body, limits.signal);
    return begun.release;
  } catch (error) {
    begun.release();
    throw error;
  }
}

/** A part in the session's folder for an attempt that has not written the session record yet. */
export interface SpooledPart {
  /** Lets the part go: call it once the attempt wrote the record, or lost. Until then pruning leaves the part. */
  release(): void;
}

/**
 * Spools part `n`: checked against the folder's file when it holds the part already, otherwise written into a
 * reserved temporary file, kept only when it has the declared size and SHA-256 (then renamed into place). The part
 * stays pinned until the answer's release.
 */
export async function spoolPart(
  site: FileSite,
  session: UploadSessionRecord,
  part: DeclaredSpoolPart,
  body: Readable,
  budget: number,
): Promise<SpooledPart> {
  const attempt = ledger.track(sessionDir(site, session.id));
  try {
    const release = await writeOrCheck(site, session, part, body, { budget, signal: attempt.signal });
    return { release };
  } catch (error) {
    throw attempt.signal.aborted ? new SpoolRemoved(`upload ${session.id}: its spooled parts were removed`) : error;
  } finally {
    attempt.untrack();
  }
}

/** The received parts this process holds, from the first: the session continues after the last of them. */
export async function spooledPrefix(site: FileSite, session: UploadSessionRecord): Promise<ReceivedPart[]> {
  const dir = sessionDir(site, session.id);
  const held: ReceivedPart[] = [];
  for (const part of session.parts) {
    if (!(await isHeld(dir, part))) break;
    held.push(part);
  }
  return held;
}

/**
 * In the session's turn: pins the session's parts while a completion reads them, once each is found still held;
 * answers how to let them go. A part no longer held: SpoolRemoved.
 */
export function holdSpooled(site: FileSite, session: UploadSessionRecord): Promise<() => void> {
  const dir = sessionDir(site, session.id);
  return ledger.inTurn(dir, async () => {
    for (const part of session.parts) {
      if (!(await isHeld(dir, part))) throw new SpoolRemoved(`upload ${session.id}: part ${part.n} is not held`);
    }
    return ledger.pin(
      session.parts.map((part) => path.join(dir, partName(part))),
      unlinkWhenFree,
    );
  });
}

/** A completion's readers of the spooled parts: streams of them, and every file they opened closed at the end. */
export interface SpoolReaders {
  /** The spooled parts in order, as one stream read in pieces; as often as asked (a store write tried again). */
  stream(): ReadableStream<Uint8Array>;
  /** Stops opening files and answers once every file opened is closed; only then may the parts' pins go. */
  closeAll(): Promise<void>;
}

export function spoolReaders(site: FileSite, session: UploadSessionRecord): SpoolReaders {
  const files = session.parts.map((part) => partPath(site, session.id, part));
  const opened = new Set<ReadStream>();
  let stopped = false;
  async function* pieces() {
    for (const file of files) {
      if (stopped) return;
      const reader = createReadStream(file, { highWaterMark: READ_PIECE_BYTES });
      opened.add(reader);
      yield* reader;
    }
  }
  return {
    stream: () => Readable.toWeb(Readable.from(pieces())) as ReadableStream<Uint8Array>,
    async closeAll() {
      stopped = true;
      await Promise.all([...opened].map(closeFully));
    },
  };
}

// In the folder's turn: a removed folder with nothing charged any more goes from disk (whatever else is in it).
async function settleNow(dir: string): Promise<void> {
  if (!ledger.isRemoved(dir) || ledger.chargedIn(dir) > 0) return;
  await rm(dir, { recursive: true, force: true });
  ledger.unmarkRemoved(dir);
}

const settle = (dir: string): Promise<void> => ledger.inTurn(dir, () => settleNow(dir)).catch(() => {});

// A doomed part nothing pins any more: unlinked in its folder's turn, then its folder settled.
function unlinkWhenFree(file: string): void {
  const dir = path.dirname(file);
  const unlink = async () => {
    if (ledger.isPinned(file)) return; // pinned again meanwhile (an attempt begun): its release frees it
    ledger.spare(file);
    await unlinkCharged(dir, path.basename(file));
    await settleNow(dir);
  };
  void ledger.inTurn(dir, unlink).catch(() => {});
}

// In the folder's turn: stops the attempts, unlinks the parts nothing pins and dooms the pinned ones; reservations
// go with their attempts. The folder goes once nothing in it is charged.
async function removeNow(dir: string): Promise<void> {
  ledger.stopAttempts(dir);
  ledger.markRemoved(dir);
  for (const name of ledger.chargedNames(dir).filter(isPartName)) {
    const file = path.join(dir, name);
    if (ledger.isPinned(file)) ledger.doom(file);
    else await unlinkCharged(dir, name);
  }
  await settleNow(dir);
}

/** Removes a session's spooled parts (as the budget invariant allows) and stops its attempts; never throws. */
export async function removeSpool(site: FileSite, id: string): Promise<void> {
  const dir = sessionDir(site, id);
  await ledger.inTurn(dir, () => removeNow(dir)).catch(() => {});
}

/** How long a session's folder rests before a sweep asks whether its session still needs it. */
const IDLE_FOLDER_MS = 60 * 60 * 1000;
/** At most this many folders are asked about in one sweep. */
const SWEEP_FOLDERS = 50;

/**
 * Removes the folders of sessions that ended, expired or are gone while this process held parts of them: a session
 * completed or taken over on another server process never comes back here to remove its folder. Only folders idle
 * for an hour are asked about, a few at a time, from `start` in the sorted list of folders on (so every folder comes
 * up in turn); `stillNeeded` reads the session record. Answers where the next sweep starts. Never throws.
 */
export async function sweepScratch(
  site: FileSite,
  stillNeeded: (id: string) => Promise<boolean>,
  now: number,
  start = 0,
): Promise<number> {
  const names = await readdir(site.scratchDir).catch(() => [] as string[]);
  const all = names.filter((name) => UPLOAD_ID.test(name)).sort();
  const from = start < all.length ? start : 0;
  const sessions = all.slice(from, from + SWEEP_FOLDERS);
  await sweepFolders(site, sessions, stillNeeded, now);
  return from + sessions.length;
}

async function sweepFolders(
  site: FileSite,
  sessions: string[],
  stillNeeded: (id: string) => Promise<boolean>,
  now: number,
) {
  for (const id of sessions) {
    const modified = (await stat(sessionDir(site, id)).catch(() => null))?.mtimeMs ?? now;
    if (now - modified < IDLE_FOLDER_MS) continue;
    if (!(await stillNeeded(id).catch(() => true))) await removeSpool(site, id);
  }
}
