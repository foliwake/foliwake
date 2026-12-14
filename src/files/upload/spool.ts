// The spool path of uploads (file-layer §6.2): parts of a `whole` format, and every part on a store without
// multipart writes, are kept on this server's scratch disk, one file per part and content
// (`<scratch>/<session>/<n>.<sha256>.part`), until the complete file can be hashed and checked; only then is it
// written to the store, streamed, create-only. A part file is named by its own SHA-256, so an attempt the session
// record did not keep never replaces the bytes of the one it kept.
//
// The scratch folder is a cache of this server process, not state: the session record in the store says which parts
// were received. A request that reaches another server process (or one whose scratch folder was lost) finds the
// parts missing, and the session goes back to the first missing part (spooledPrefix), so the client sends them
// again. Nothing else depends on the folder.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { WHOLE_VALIDATION_MAX } from '../limits.js';
import type { FileSite } from './context.js';
import type { ReceivedPart, UploadSessionRecord } from './sessions.js';

const READ_PIECE_BYTES = 1024 * 1024;

const UPLOAD_ID = /^up_[0-9a-f]{32}$/;

// A session's folder; only for an id this engine makes (sessions.ts checks every record it reads).
function sessionDir(site: FileSite, id: string): string {
  if (!UPLOAD_ID.test(id)) throw new Error(`not an upload session id: ${JSON.stringify(id)}`);
  return path.join(site.scratchDir, id);
}
const partPath = (site: FileSite, id: string, part: Pick<ReceivedPart, 'n' | 'sha256'>): string =>
  path.join(sessionDir(site, id), `${part.n}.${part.sha256}.part`);

/** A part that did not arrive as declared: its size or its SHA-256. */
export class PartMismatch extends Error {}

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

/** The session's scratch space is taken by other attempts at it. */
export class SpoolFull extends Error {}

/**
 * The scratch a session may take: the file and two parts (attempts in progress besides the parts the record names);
 * for a file its format checks whole, never more than WHOLE_VALIDATION_MAX (file-layer §6.2). An attempt reserves its
 * part's size first: its temporary file is created, empty, with that size in its name, before anything is counted,
 * so of two attempts that count at once neither misses the other.
 */
export function spoolBudgetOf(session: UploadSessionRecord, checkedWhole: boolean): number {
  const budget = session.bytes + 2 * session.partBytes;
  return checkedWhole ? Math.min(budget, WHOLE_VALIDATION_MAX) : budget;
}

/**
 * This server process's mark in the names of its attempts: an attempt of another process (one that died, or was
 * restarted) holds its reservation only for a short while, so a restarted server resumes at once.
 */
const PROCESS_MARK = randomBytes(4).toString('hex');

const attemptName = (part: { n: number; sha256: string; bytes: number }): string =>
  `${part.n}.${part.sha256}.${PROCESS_MARK}${randomBytes(2).toString('hex')}.${part.bytes}.tmp`;

/** How often a live attempt renews its reservation (its temporary file's time): well within the foreign grace. */
export const RENEW_MS = 5 * 1000;

// Keeps an attempt's reservation alive while it runs, also while its client pauses; answers how to stop. A
// reservation another process gave up (its file is gone: a process paused past the grace) aborts the attempt.
function renewing(temporary: string, lost: AbortController): () => void {
  const timer = setInterval(() => {
    const now = new Date();
    utimes(temporary, now, now).catch(() => lost.abort());
  }, RENEW_MS);
  timer.unref();
  return () => clearInterval(timer);
}

// Creates the attempt's temporary file (its reservation), then checks the folder's total; over it, gives it up.
async function reserve(site: FileSite, session: UploadSessionRecord, part: DeclaredSpoolPart, budget: Budget) {
  const dir = sessionDir(site, session.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dir, attemptName(part));
  await writeFile(temporary, '', { flag: 'wx', mode: 0o600 });
  const counted = await pruneSpool(site, session, budget.now).catch(async (error: unknown) => {
    await rm(temporary, { force: true }); // a count that failed holds no reservation
    throw error;
  });
  if (counted <= budget.bytes) return temporary;
  await rm(temporary, { force: true });
  throw new SpoolFull(`upload ${session.id}: its scratch space is taken`);
}

/** The scratch bytes a session may take, and the time now. */
export interface Budget {
  bytes: number;
  now: number;
}

/**
 * Whether this folder already holds the part's bytes (kept before a rollback on another process): a part file is
 * named by its SHA-256 and was kept only with its declared size and hash. Its time is renewed, so it stays until the
 * record names it again. The completion hashes the whole file again in any case.
 */
async function keepsPart(site: FileSite, session: UploadSessionRecord, part: DeclaredSpoolPart): Promise<boolean> {
  const file = partPath(site, session.id, part);
  if ((await sizeOf(file)) !== part.bytes) return false;
  const now = new Date();
  return utimes(file, now, now).then(
    () => true,
    () => false,
  );
}

// Reads a part body this folder holds already, held to its declared size and SHA-256 like any other; writes nothing.
async function checkWithoutWriting(part: DeclaredSpoolPart, body: Readable): Promise<void> {
  const seen = { bytes: 0, hash: createHash('sha256') };
  await pipeline(body, hashing(seen), new Writable({ write: (_chunk, _encoding, done) => done() }));
  checkSeen(part, seen);
}

// A part body read whole: held to its declared size and SHA-256.
function checkSeen(part: DeclaredSpoolPart, seen: { bytes: number; hash: ReturnType<typeof createHash> }) {
  if (seen.bytes !== part.bytes) throw new PartMismatch(`part ${part.n} has ${seen.bytes} of ${part.bytes} bytes`);
  if (seen.hash.digest('hex') !== part.sha256) throw new PartMismatch(`part ${part.n} has another SHA-256`);
}

// An attempt whose reservation another process gave up (its file gone) has no scratch space: SpoolFull.
function lostReservation(error: unknown, lost: AbortSignal): unknown {
  const isGone = lost.aborted || (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  return isGone ? new SpoolFull("the attempt's scratch reservation was given up") : error;
}

/** A part as a request declares it. */
type DeclaredSpoolPart = { n: number; bytes: number; sha256: string };

/**
 * Writes part `n` to the scratch folder: into its reserved temporary file, kept only when it has the declared size and
 * SHA-256 (then renamed into place; a part file is named by its SHA-256, so it replaces only the same bytes).
 */
export async function spoolPart(
  site: FileSite,
  session: UploadSessionRecord,
  part: DeclaredSpoolPart,
  body: Readable,
  budget: Budget,
): Promise<void> {
  if (await keepsPart(site, session, part)) return checkWithoutWriting(part, body);
  const temporary = await reserve(site, session, part, budget);
  const lost = new AbortController();
  const stopRenewing = renewing(temporary, lost);
  const seen = { bytes: 0, hash: createHash('sha256') };
  try {
    // `r+`: the reservation is written, never created again once another process gave it up.
    const reserved = createWriteStream(temporary, { flags: 'r+', mode: 0o600 });
    await pipeline(body, hashing(seen), reserved, { signal: lost.signal });
    checkSeen(part, seen);
    await rename(temporary, partPath(site, session.id, part));
  } catch (error) {
    throw lostReservation(error, lost.signal);
  } finally {
    stopRenewing();
    await rm(temporary, { force: true });
  }
}

async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await stat(file)).size;
  } catch {
    return null;
  }
}

/** The received parts this server still holds, from the first: the session continues after the last of them. */
export async function spooledPrefix(site: FileSite, session: UploadSessionRecord): Promise<ReceivedPart[]> {
  const held: ReceivedPart[] = [];
  for (const part of session.parts) {
    if ((await sizeOf(partPath(site, session.id, part))) !== part.bytes) break;
    held.push(part);
  }
  return held;
}

/** The spooled parts in order, as one stream read in pieces. */
export function spooledStream(site: FileSite, session: UploadSessionRecord): ReadableStream<Uint8Array> {
  const files = session.parts.map((part) => partPath(site, session.id, part));
  async function* pieces() {
    for (const file of files) yield* createReadStream(file, { highWaterMark: READ_PIECE_BYTES });
  }
  return Readable.toWeb(Readable.from(pieces())) as ReadableStream<Uint8Array>;
}

/** A part file of an attempt still being written is left alone for this long. */
const ATTEMPT_GRACE_MS = 10 * 60 * 1000;
const PART_FILE = /^([1-9][0-9]*)\.([0-9a-f]{64})\.part$/;

const TEMPORARY_FILE = /^[1-9][0-9]*\.[0-9a-f]{64}\.([0-9a-f]{8})[0-9a-f]{4}\.([0-9]+)\.tmp$/;
/**
 * An attempt of another server process holds its reservation this long after its last renewal (RENEW_MS): a live
 * attempt keeps it, one whose process died gives it up soon.
 */
const FOREIGN_ATTEMPT_GRACE_MS = 30 * 1000;

const isRecent = async (file: string, now: number): Promise<boolean> =>
  now - ((await stat(file).catch(() => null))?.mtimeMs ?? 0) < ATTEMPT_GRACE_MS;

/**
 * What a file of the session's folder counts for, or null when it is no longer needed: a part the record names (its
 * size), an attempt in progress (the size it reserved), or a part just renamed into place whose attempt has not
 * written the record yet (recent: its size). An attempt's temporary file that is gone by the time it is looked at was
 * just renamed (its part was not in the listing yet) or given up: its reservation still counts, so a count never
 * misses an attempt. Anything else (an attempt that lost or died, a part a rollback forgot) goes after the grace time.
 */
export async function neededBytes(file: string, name: string, session: UploadSessionRecord, now: number) {
  const part = PART_FILE.exec(name);
  const named = part && session.parts.some((each) => each.n === Number(part[1]) && each.sha256 === part[2]);
  if (named || (part && (await isRecent(file, now)))) return (await sizeOf(file)) ?? 0;
  const attempt = TEMPORARY_FILE.exec(name);
  if (attempt === null) return null;
  const modified = (await stat(file).catch(() => null))?.mtimeMs;
  const grace = attempt[1] === PROCESS_MARK ? ATTEMPT_GRACE_MS : FOREIGN_ATTEMPT_GRACE_MS;
  return modified === undefined || now - modified < grace ? Number(attempt[2]) : null;
}

// The names in a folder; none when it does not exist. Any other failure is an error: a count never fails open.
async function listing(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Removes what is no longer needed (see neededBytes) and answers the bytes the folder holds or has reserved. A part
 * renamed into place but not yet recorded is kept for the grace time: pruning never races the attempt that wins.
 */
export async function pruneSpool(site: FileSite, session: UploadSessionRecord, now: number): Promise<number> {
  const dir = sessionDir(site, session.id);
  const names = await listing(dir);
  let kept = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    const needed = await neededBytes(file, name, session, now);
    if (needed === null) await rm(file, { force: true });
    else kept += needed;
  }
  return kept;
}

/**
 * Removes this attempt's part file when the session record (read after it lost) names other bytes for its part. A
 * part the record does not name (a rollback) is left: a replay of it may be using the file, and pruning removes it
 * after the grace time when nothing does.
 */
export async function dropLostPart(site: FileSite, session: UploadSessionRecord, part: { n: number; sha256: string }) {
  const named = session.parts.find((each) => each.n === part.n);
  if (named !== undefined && named.sha256 !== part.sha256) await rm(partPath(site, session.id, part), { force: true });
}

/** How long a session's folder rests before a sweep asks whether its session still needs it. */
const IDLE_FOLDER_MS = 60 * 60 * 1000;
/** At most this many folders are asked about in one sweep. */
const SWEEP_FOLDERS = 50;

/**
 * Removes the folders of sessions that ended, expired or are gone while this server held parts of them: a session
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
  const names = await listing(site.scratchDir).catch(() => [] as string[]);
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

/** Removes a session's spooled parts; never throws. */
export async function removeSpool(site: FileSite, id: string): Promise<void> {
  await rm(sessionDir(site, id), { recursive: true, force: true }).catch(() => {});
}
