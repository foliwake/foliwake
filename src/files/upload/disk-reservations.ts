// What this server process has given away of its disk and not written yet, in memory, by session folder: the one place
// that counts it. An upload is admitted when
//
//   its need ≤ what was free on the disk − what this process wrote while it was asked − what is reserved, not written
//
// Every byte counts once, as reserved until it is written and as missing from the free space after. Where that cannot
// be told it counts twice, never not at all:
// - Written is what the disk has taken (the write was done), not what is on its way or in a buffer. A part says so of
//   its file (spool-ledger.ts onDiskIn), the stored copy by what its store tells (`onWritten` of a streamed write).
// - The disk is asked while other uploads write, and its answer may hold those bytes or not: they are taken off it.
// - A file is no longer written from the moment its removal begins.
// - One upload is judged at a time, its reservation included, so no two are given the same room.
//
// Those that wait to be judged are bounded, and one whose client left goes at once. A disk that gives no answer is
// asked once and waited for once: whoever comes to be judged until it answers is told that there is no room.
//
// A reservation is one for a session, however many of its requests use it. It is live while one of them holds it, and
// for a while after the last; then it lapses. An ended session gives its reservation back once nobody holds it.
import { unlessAborted } from '../../shared/idle-watch.js';
import { type InTurn, turns } from '../../shared/turns.js';
import { within } from '../../shared/within.js';
import { uploadsBusy } from './problems.js';
import * as ledger from './spool-ledger.js';

/** What an upload takes of the disk at most: its spooled parts, and the stored file where that is on the disk too. */
export interface DiskNeed {
  spool: number;
  copy: number;
}

interface Reservation {
  need: DiskNeed;
  /** The bytes of the copy that are written. */
  copied: number;
  holders: number;
  /** When it was last let go. */
  at: number;
  isEnded: boolean;
}

const reservations = new Map<string, Reservation>();

const isLapsed = ({ holders, at }: Reservation, since: number): boolean => holders === 0 && at <= since;

/** What of a need is still to be written. */
const restOf = (need: DiskNeed, onDisk: number, copied: number): number =>
  Math.max(0, need.spool - onDisk) + Math.max(0, need.copy - copied);

/** The bytes reserved and not written, those of `except` left out; reservations nobody used since `since` lapse. */
function outstanding(since: number, except: string | null): number {
  let sum = 0;
  for (const [dir, reservation] of reservations) {
    if (isLapsed(reservation, since)) reservations.delete(dir);
    else if (dir !== except) sum += restOf(reservation.need, ledger.onDiskIn(dir), reservation.copied);
  }
  return sum;
}

/** An upload that asks for room. */
export interface DiskRequest {
  /** The folder of its session; null: it has none yet. */
  dir: string | null;
  need: DiskNeed;
  /** Reservations last used before this time are over. */
  since: number;
  /** What stays free on the disk whatever is uploaded. */
  keptFree: number;
  /** Which disk is asked: requests of one name share a question that it has not answered yet. */
  disk: string;
  freeBytes: () => Promise<number>;
  /** Aborted when nobody waits for the answer any more: it leaves the queue and reserves nothing. */
  signal: AbortSignal | undefined;
}

/** A disk that does not say for so long how much is free has no room to give. */
export const DISK_ANSWERS_MS = 10_000;

/** A question to a disk that is not answered yet. */
interface Question {
  free: Promise<number>;
  /** What had been written when it was asked. */
  before: number;
  /** It was waited for in vain. Until it is answered after all, the disk is neither asked nor waited for again. */
  isSilent: boolean;
}

const questions = new Map<string, Question>();

/** The question to this disk that is still open, or a new one. */
function questionTo({ disk, freeBytes }: DiskRequest): Question {
  const open = questions.get(disk);
  if (open !== undefined) return open;
  const question: Question = { before: ledger.writtenSoFar(), free: freeBytes(), isSilent: false };
  questions.set(disk, question);
  const answered = () => void questions.delete(disk);
  question.free.then(answered, answered);
  return question;
}

class DiskSilent extends Error {}

/** What is free now at least: what this process wrote since the disk was asked is taken off its answer. */
async function freeNow(request: DiskRequest, signal: AbortSignal): Promise<number> {
  const question = questionTo(request);
  if (question.isSilent) return 0;
  try {
    const free = within(DISK_ANSWERS_MS, question.free, () => new DiskSilent());
    return (await unlessAborted(free, signal)) - (ledger.writtenSoFar() - question.before);
  } catch (error) {
    if (!(error instanceof DiskSilent)) throw error;
    question.isSilent = true;
    return 0;
  }
}

/** Whether there is room. Nothing may be waited for between this answer and the reservation that relies on it. */
async function hasRoom(request: DiskRequest, signal: AbortSignal): Promise<boolean> {
  const { dir, need, since, keptFree } = request;
  const free = await freeNow(request, signal);
  signal.throwIfAborted();
  const rest = restOf(need, dir === null ? 0 : ledger.onDiskIn(dir), 0);
  return rest <= free - outstanding(since, dir) - keptFree;
}

/** How many uploads may be judged or wait for it at once: a disk answers in milliseconds, so more mean that it hangs. */
export const ADMISSIONS_AT_ONCE = 64;

const oneByOne: InTurn = turns(1);
const NEVER = new AbortController().signal;
let admissions = 0;

const BUSY = () => uploadsBusy('Many uploads are asking for room on the disk; ask again shortly.');

/** Runs `judge` when it is the turn of this request; over the bound it is refused at once, to ask again. */
async function judged<T>({ signal = NEVER }: DiskRequest, judge: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (admissions >= ADMISSIONS_AT_ONCE) throw BUSY();
  admissions += 1;
  try {
    return await oneByOne(signal, () => judge(signal));
  } finally {
    admissions -= 1;
  }
}

/** Whether an upload would be admitted now; reserves nothing. */
export const fitsNow = (request: DiskRequest): Promise<boolean> =>
  judged(request, (signal) => hasRoom(request, signal));

/** The live reservation of a session, held once more; null when it has none. */
function joined(dir: string, since: number): DiskHold | null {
  const reservation = reservations.get(dir);
  if (reservation === undefined || isLapsed(reservation, since)) return null;
  return new DiskHold(dir, reservation);
}

/**
 * The reservation of a session, held: the live one it has, or a new one for its whole need. Null when there is no room.
 */
export async function holdDisk(request: DiskRequest & { dir: string }): Promise<DiskHold | null> {
  const { dir, need, since } = request;
  const live = joined(dir, since);
  if (live !== null) return live;
  return judged(request, async (signal) => {
    const meanwhile = joined(dir, since); // another request of the session was judged first
    if (meanwhile !== null || !(await hasRoom(request, signal))) return meanwhile;
    const reservation: Reservation = { need, copied: 0, holders: 0, at: 0, isEnded: false };
    reservations.set(dir, reservation);
    return new DiskHold(dir, reservation);
  });
}

/** One request's part in the reservation of its session, which is live until every one is released. */
export class DiskHold {
  readonly #dir: string;
  readonly #reservation: Reservation;
  #isReleased = false;
  #hasCopied = false;

  constructor(dir: string, reservation: Reservation) {
    this.#dir = dir;
    this.#reservation = reservation;
    reservation.holders += 1;
  }

  /** The store begins to write the file, perhaps once more: nothing of it is written yet. */
  copyBegins(): void {
    this.#hasCopied = true;
    this.#reservation.copied = 0;
  }

  /** The store wrote so many more bytes of the file to the disk. */
  readonly copyWrote = (bytes: number): void => {
    this.#reservation.copied += bytes;
    ledger.countWritten(bytes);
  };

  /** Lets the reservation go. A copy that did not end the session is no part of it any more. */
  release(now: number): void {
    if (this.#isReleased) return;
    this.#isReleased = true;
    const reservation = this.#reservation;
    if (this.#hasCopied) reservation.copied = 0;
    reservation.holders -= 1;
    reservation.at = now;
    if (reservation.isEnded && reservation.holders === 0) forget(this.#dir, reservation);
  }
}

function forget(dir: string, reservation: Reservation): void {
  if (reservations.get(dir) === reservation) reservations.delete(dir);
}

/**
 * The session ended: its reservation goes, at once or with the last request that holds it. No part of it comes any
 * more; a copy on its way is still written.
 */
export function endReservation(dir: string): void {
  const reservation = reservations.get(dir);
  if (reservation === undefined) return;
  reservation.isEnded = true;
  reservation.need = { spool: 0, copy: reservation.need.copy };
  if (reservation.holders === 0) forget(dir, reservation);
}
