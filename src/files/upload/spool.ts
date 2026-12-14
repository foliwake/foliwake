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
// Within the process, the steps that change a session's folder take turns (one at a time per folder): reserving
// scratch, putting a part in place, pruning, removing. A part file that an attempt or a completion still uses is
// pinned, and pruning leaves it; only removing the folder (the session ended) takes it, and stops those attempts.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { WHOLE_VALIDATION_MAX } from '../limits.js';
import type { FileSite } from './context.js';
import { type ReceivedPart, type UploadSessionRecord, readSession } from './sessions.js';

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

/** The session's spooled parts were removed (it ended) while the attempt ran. */
export class SpoolRemoved extends Error {}

/** A part as a request declares it. */
type DeclaredSpoolPart = { n: number; bytes: number; sha256: string };

/** Steps on one session folder that must not interleave, by folder: each waits for the one before it. */
const turns = new Map<string, Promise<void>>();

async function inTurn<T>(dir: string, step: () => Promise<T>): Promise<T> {
  const before = turns.get(dir) ?? Promise.resolve();
  const mine = before.then(step);
  const done = mine.then(
    () => {},
    () => {},
  );
  turns.set(dir, done);
  try {
    return await mine;
  } finally {
    if (turns.get(dir) === done) turns.delete(dir);
  }
}

/** Part files in use, by path, with how many users: pruning leaves them. */
const pins = new Map<string, number>();

// Pins the files; answers how to let them go (once).
function pin(files: string[]): () => void {
  for (const file of files) pins.set(file, (pins.get(file) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const file of files) unpin(file);
  };
}

function unpin(file: string): void {
  const left = (pins.get(file) ?? 1) - 1;
  if (left > 0) pins.set(file, left);
  else pins.delete(file);
}

// The files of a folder pinned now.
function pinnedIn(dir: string): Set<string> {
  return new Set([...pins.keys()].filter((file) => path.dirname(file) === dir));
}

/** Attempts in progress, by session folder: removing the folder stops them. */
const attempts = new Map<string, Set<AbortController>>();

// Registers an attempt on the folder; answers its signal and how to end the registration.
function track(dir: string) {
  const attempt = new AbortController();
  const all = attempts.get(dir) ?? new Set<AbortController>();
  all.add(attempt);
  attempts.set(dir, all);
  const untrack = () => {
    all.delete(attempt);
    if (all.size === 0 && attempts.get(dir) === all) attempts.delete(dir);
  };
  return { signal: attempt.signal, untrack };
}

function stopAttempts(dir: string): void {
  for (const attempt of attempts.get(dir) ?? []) attempt.abort();
}

/**
 * The scratch a session may take: the file and two parts (attempts in progress besides the parts the record names);
 * for a file its format checks whole, never more than WHOLE_VALIDATION_MAX (file-layer §6.2). An attempt reserves its
 * part's size first (its temporary file, empty, with that size in its name), counted in the session's turn.
 */
export function spoolBudgetOf(session: UploadSessionRecord, checkedWhole: boolean): number {
  const budget = session.bytes + 2 * session.partBytes;
  return checkedWhole ? Math.min(budget, WHOLE_VALIDATION_MAX) : budget;
}

const attemptName = (part: DeclaredSpoolPart): string =>
  `${part.n}.${part.sha256}.${randomBytes(6).toString('hex')}.${part.bytes}.tmp`;

const PART_FILE = /^[1-9][0-9]*\.[0-9a-f]{64}\.part$/;
const TEMPORARY_FILE = /^[1-9][0-9]*\.[0-9a-f]{64}\.[0-9a-f]{12}\.([0-9]+)\.tmp$/;

// A file's size, or null when it does not exist. Any other failure is an error: a count never fails open.
async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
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

// The part files the session record names now, read from the store.
async function namedParts(site: FileSite, id: string): Promise<Set<string>> {
  const found = await readSession(site.store, id);
  return new Set((found?.value.parts ?? []).map(partName));
}

/**
 * What a file of the session's folder counts for, or null when it is no longer needed: a part the record names or
 * one in use (its size), or an attempt in progress (the size it reserved: every temporary file here belongs to an
 * attempt of this process that removes it when it ends). Anything else (a part of an attempt that lost, a part a
 * rollback forgot) goes.
 */
async function neededBytes(file: string, name: string, named: Set<string>, inUse: Set<string>) {
  if (!PART_FILE.test(name)) return reservedBy(name);
  if (!named.has(name) && !inUse.has(file)) return null;
  return (await sizeOf(file)) ?? 0; // a part that no longer exists takes no space; a failed stat fails the count
}

// The bytes an attempt's temporary file reserved, or null when the name is no attempt's.
function reservedBy(name: string): number | null {
  const attempt = TEMPORARY_FILE.exec(name);
  return attempt === null ? null : Number(attempt[1]);
}

/**
 * In the session's turn: removes what is no longer needed and answers the bytes the folder holds or has reserved.
 * The pins are taken before the record is read: an attempt lets its part go only after it wrote the record, so a
 * part not pinned then is either named by the record read after, or not needed.
 */
async function prune(site: FileSite, id: string): Promise<number> {
  const dir = sessionDir(site, id);
  const inUse = pinnedIn(dir);
  const names = await listing(dir);
  const named = await namedParts(site, id);
  let kept = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    const needed = await neededBytes(file, name, named, inUse);
    if (needed === null) await rm(file, { force: true });
    else kept += needed;
  }
  return kept;
}

/** Removes what the session no longer needs (see prune); answers the bytes its folder holds or has reserved. */
export function pruneSpool(site: FileSite, id: string): Promise<number> {
  return inTurn(sessionDir(site, id), () => prune(site, id));
}

// In the session's turn: creates the attempt's temporary file (its reservation), then counts; over it, gives it up.
async function reserve(site: FileSite, id: string, part: DeclaredSpoolPart, budget: number): Promise<string> {
  const dir = sessionDir(site, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dir, attemptName(part));
  await writeFile(temporary, '', { flag: 'wx', mode: 0o600 });
  const counted = await prune(site, id).catch(async (error: unknown) => {
    await rm(temporary, { force: true }); // a count that failed holds no reservation
    throw error;
  });
  if (counted <= budget) return temporary;
  await rm(temporary, { force: true });
  throw new SpoolFull(`upload ${id}: its scratch space is taken`);
}

/** What an attempt is held to: the session's scratch budget, and the signal that its folder was removed. */
interface AttemptLimits {
  budget: number;
  signal: AbortSignal;
}

// In the session's turn: null when the folder already holds the part's bytes (kept before a rollback elsewhere;
// a part file is named by its SHA-256 and was kept only with its declared size), else the attempt's reservation.
async function heldOrReserved(site: FileSite, id: string, part: DeclaredSpoolPart, limits: AttemptLimits) {
  if (limits.signal.aborted) throw new SpoolRemoved('the spooled parts were removed');
  if ((await sizeOf(partPath(site, id, part))) === part.bytes) return null;
  return reserve(site, id, part, limits.budget);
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

// Writes the body into its reservation, opened without creating it (`r+`): a reservation removed meanwhile is never
// made again. Kept only with the declared size and SHA-256.
async function writeReserved(temporary: string, part: DeclaredSpoolPart, body: Readable, signal: AbortSignal) {
  const seen = { bytes: 0, hash: createHash('sha256') };
  const reserved = createWriteStream(temporary, { flags: 'r+', mode: 0o600 });
  await pipeline(body, hashing(seen), reserved, { signal });
  checkSeen(part, seen);
}

// In the session's turn: the checked part renamed into place, unless the folder was removed meanwhile. A part file
// already there with the part's size (another attempt at the same bytes came first) is kept, never renamed over: a
// reader may hold it open, and a replaced file it holds would take space that no count sees. The copy goes (finally).
async function putInPlace(temporary: string, file: string, part: DeclaredSpoolPart, signal: AbortSignal) {
  if (signal.aborted) throw new SpoolRemoved('the spooled parts were removed');
  if ((await sizeOf(file)) === part.bytes) return;
  await rename(temporary, file);
}

// The part checked against what the folder holds, or written there; nothing is left of an attempt that failed.
async function writeOrCheck(
  site: FileSite,
  session: UploadSessionRecord,
  part: DeclaredSpoolPart,
  body: Readable,
  limits: AttemptLimits,
): Promise<void> {
  const dir = sessionDir(site, session.id);
  const temporary = await inTurn(dir, () => heldOrReserved(site, session.id, part, limits));
  if (temporary === null) return checkWithoutWriting(part, body, limits.signal);
  try {
    await writeReserved(temporary, part, body, limits.signal);
    const file = partPath(site, session.id, part);
    await inTurn(dir, () => putInPlace(temporary, file, part, limits.signal));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** A part in the session's folder for an attempt that has not written the session record yet. */
export interface SpooledPart {
  /** Lets the part go: call it once the attempt wrote the record, or lost. Until then pruning leaves the part. */
  release(): void;
}

/**
 * Spools part `n`: checked against the folder's file when it holds the part already, otherwise written into a
 * reserved temporary file, kept only when it has the declared size and SHA-256 (then renamed into place; a part file
 * is named by its SHA-256, so it replaces only the same bytes). The part stays pinned until the answer's release.
 */
export async function spoolPart(
  site: FileSite,
  session: UploadSessionRecord,
  part: DeclaredSpoolPart,
  body: Readable,
  budget: number,
): Promise<SpooledPart> {
  const dir = sessionDir(site, session.id);
  const release = pin([partPath(site, session.id, part)]);
  const attempt = track(dir);
  try {
    await writeOrCheck(site, session, part, body, { budget, signal: attempt.signal });
    return { release };
  } catch (error) {
    release();
    throw attempt.signal.aborted ? new SpoolRemoved(`upload ${session.id}: its spooled parts were removed`) : error;
  } finally {
    attempt.untrack();
  }
}

/** The received parts this server holds, from the first: the session continues after the last of them. */
export async function spooledPrefix(site: FileSite, session: UploadSessionRecord): Promise<ReceivedPart[]> {
  const held: ReceivedPart[] = [];
  for (const part of session.parts) {
    if ((await sizeOf(partPath(site, session.id, part))) !== part.bytes) break;
    held.push(part);
  }
  return held;
}

/** Pins the session's parts while a completion reads them; answers how to let them go. */
export function holdSpooled(site: FileSite, session: UploadSessionRecord): () => void {
  return pin(session.parts.map((part) => partPath(site, session.id, part)));
}

/** The spooled parts in order, as one stream read in pieces. */
export function spooledStream(site: FileSite, session: UploadSessionRecord): ReadableStream<Uint8Array> {
  const files = session.parts.map((part) => partPath(site, session.id, part));
  async function* pieces() {
    for (const file of files) yield* createReadStream(file, { highWaterMark: READ_PIECE_BYTES });
  }
  return Readable.toWeb(Readable.from(pieces())) as ReadableStream<Uint8Array>;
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

/** Removes a session's spooled parts, in its turn, and stops its attempts in progress; never throws. */
export async function removeSpool(site: FileSite, id: string): Promise<void> {
  const dir = sessionDir(site, id);
  const remove = async () => {
    stopAttempts(dir);
    await rm(dir, { recursive: true, force: true });
  };
  await inTurn(dir, remove).catch(() => {});
}
