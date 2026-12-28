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
// A charge also says how much of its file is on the disk by now, which is another question: what the disk still has to
// give is counted from that (disk-reservations.ts), never from the charges.
//
// This module reserves, writes, puts in place, prunes and pins; spool-files.ts names, finds and unlinks the files,
// spool-readers.ts reads them for a completion, spool-removal.ts removes a folder, and spool-ledger.ts keeps the
// in-memory state. Each holds to the invariant above.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { WHOLE_VALIDATION_MAX } from '../limits.js';
import { closeFully } from './close-fully.js';
import type { FileSite } from './context.js';
import { countedWriteStream } from './counted-file.js';
import { type ReceivedPart, type UploadSessionRecord, readSession } from './sessions.js';
import * as ledger from './spool-ledger.js';
import { isHeld, isPartName, partName, sessionDir, settle, unlinkCharged, unlinkWhenFree } from './spool-files.js';

export { type SpoolReaders, spoolReaders } from './spool-readers.js';
export { removeSpool, sweepScratch } from './spool-removal.js';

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
export function spoolBudgetOf(
  session: Pick<UploadSessionRecord, 'bytes' | 'partBytes'>,
  checkedWhole: boolean,
): number {
  const budget = session.bytes + 2 * session.partBytes;
  return checkedWhole ? Math.min(budget, WHOLE_VALIDATION_MAX) : budget;
}

/** The bytes a session's folder charges now (the budget invariant above). */
export const chargedBytes = (site: FileSite, id: string): number => ledger.chargedIn(sessionDir(site, id));

const attemptName = (part: DeclaredSpoolPart): string =>
  `${part.n}.${part.sha256}.${randomBytes(6).toString('hex')}.${part.bytes}.tmp`;

// The part files the session record names now, read from the store.
async function namedParts(site: FileSite, id: string): Promise<Set<string>> {
  const found = await readSession(site.store, id);
  return new Set((found?.value.parts ?? []).map(partName));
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
export function pruneSpool(site: FileSite, id: string, gone?: AbortSignal): Promise<number> {
  return ledger.folderTurns.request(sessionDir(site, id), gone, () => prune(site, id));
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

/**
 * What an attempt is held to: the session's scratch budget, and the signal that its folder or its client is gone.
 * `gone`: the client alone.
 */
interface AttemptLimits {
  budget: number;
  signal: AbortSignal;
  gone: AbortSignal | undefined;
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
  const [dir, name] = [path.dirname(temporary), path.basename(temporary)];
  const reserved = countedWriteStream(temporary, (bytes) => ledger.wrote(dir, name, bytes));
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
  ledger.charge(dir, partName(part), part.bytes, part.bytes);
}

// Settles the folder in its turn, and waits for that unless the client is gone: the folder is settled all the same, but
// a request that nobody waits for must not hold its disk until a stuck folder moves.
async function settleFor(dir: string, gone: AbortSignal | undefined): Promise<void> {
  void settle(dir);
  await ledger.folderTurns.following(dir, async () => {}, gone).catch(() => {});
}

// The body written into the reservation and put in place; the reservation is given back in any case.
async function writeAndPlace(
  dir: string,
  temporary: string,
  part: DeclaredSpoolPart,
  body: Readable,
  { signal, gone }: AttemptLimits,
) {
  try {
    await writeReserved(temporary, part, body, signal);
    await ledger.folderTurns.following(dir, () => putInPlace(dir, temporary, part, signal), signal);
  } finally {
    await unlinkCharged(dir, path.basename(temporary));
    await settleFor(dir, gone);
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
  const reserving = () => begin(site, session.id, part, limits);
  const begun = await ledger.folderTurns.request(dir, limits.signal, reserving);
  try {
    if (begun.temporary === null) await checkWithoutWriting(part, body, limits.signal);
    else await writeAndPlace(dir, begun.temporary, part, body, limits);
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
 * stays pinned until the answer's release. `gone`: its client left, so it waits for no turn any more.
 */
export async function spoolPart(
  site: FileSite,
  session: UploadSessionRecord,
  part: DeclaredSpoolPart,
  body: Readable,
  budget: number,
  gone?: AbortSignal,
): Promise<SpooledPart> {
  const attempt = ledger.track(sessionDir(site, session.id));
  const signal = gone ? AbortSignal.any([attempt.signal, gone]) : attempt.signal;
  try {
    return { release: await writeOrCheck(site, session, part, body, { budget, signal, gone }) };
  } catch (error) {
    if (attempt.signal.aborted) throw new SpoolRemoved(`upload ${session.id}: its spooled parts were removed`);
    gone?.throwIfAborted();
    throw error;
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
export function holdSpooled(site: FileSite, session: UploadSessionRecord, gone?: AbortSignal): Promise<() => void> {
  const dir = sessionDir(site, session.id);
  return ledger.folderTurns.request(dir, gone, async () => {
    for (const part of session.parts) {
      if (!(await isHeld(dir, part))) throw new SpoolRemoved(`upload ${session.id}: part ${part.n} is not held`);
    }
    return ledger.pin(
      session.parts.map((part) => path.join(dir, partName(part))),
      unlinkWhenFree,
    );
  });
}
