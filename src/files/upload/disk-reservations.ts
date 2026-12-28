// What this server process has given away of its disk and not written yet, in memory, by session folder: the one place
// that counts it. The room for another upload is
//
//   what is free on the disk − what the reservations of the others still have to write
//
// so every byte counts once: before it is written as reserved, and then as missing from the free space, never as both
// and never as neither. What of a reservation is written is asked of the files themselves (spool-ledger.ts onDiskIn):
// a part that is announced and has not arrived is still to be written.
//
// The disk is asked while other uploads write. So what is outstanding is taken before and after the question, and the
// larger number of each upload counts: a byte written in between may be missing from the answer or not.
//
// A reservation is one for a session, however many of its requests use it. It is live while one of them holds it, and
// for a while after the last; then it lapses. An ended session gives its reservation back once nobody holds it.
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

const outstandingOf = (dir: string, { need, copied }: Reservation): number =>
  Math.max(0, need.spool - ledger.onDiskIn(dir)) + Math.max(0, need.copy - copied);

/** By session folder: the bytes reserved and not written; reservations nobody used since `since` lapse. */
function outstanding(since: number): Map<string, number> {
  const bytes = new Map<string, number>();
  for (const [dir, reservation] of reservations) {
    if (isLapsed(reservation, since)) reservations.delete(dir);
    else bytes.set(dir, outstandingOf(dir, reservation));
  }
  return bytes;
}

/** The disk as it was asked for one upload: the free bytes, and what was reserved and written right before. */
export interface Measured {
  free: number;
  before: ReadonlyMap<string, number>;
  /** What the upload itself had on the disk. */
  own: number;
}

/** Asks the disk for the upload with this folder; null: one that has none yet. */
export async function measure(dir: string | null, since: number, freeBytes: () => Promise<number>): Promise<Measured> {
  const before = outstanding(since);
  const own = dir === null ? 0 : ledger.onDiskIn(dir);
  return { free: await freeBytes(), before, own };
}

/** What the others still have to write: of each the larger number, before the disk was asked or now. */
function outstandingBeside(dir: string | null, before: ReadonlyMap<string, number>, now: ReadonlyMap<string, number>) {
  let sum = 0;
  for (const other of new Set([...before.keys(), ...now.keys()])) {
    if (other !== dir) sum += Math.max(before.get(other) ?? 0, now.get(other) ?? 0);
  }
  return sum;
}

/** Whether the upload has room for what it still has to write, with `keptFree` bytes left over. */
export function hasRoom(
  { free, before, own }: Measured,
  { dir, need, since, keptFree }: { dir: string | null; need: DiskNeed; since: number; keptFree: number },
): boolean {
  const written = dir === null ? 0 : Math.min(own, ledger.onDiskIn(dir));
  const rest = Math.max(0, need.spool - written) + need.copy;
  return rest <= free - outstandingBeside(dir, before, outstanding(since)) - keptFree;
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

  /**
   * The stored file on its way to the disk: a piece counts as written once the next one is asked for. A copy tried
   * again begins anew.
   */
  copying(file: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reservation = this.#reservation;
    this.#hasCopied = true;
    reservation.copied = 0;
    let onItsWay = 0;
    const count = new TransformStream<Uint8Array, Uint8Array>(
      {
        transform(piece, controller) {
          reservation.copied += onItsWay;
          onItsWay = piece.byteLength;
          controller.enqueue(piece);
        },
        flush() {
          reservation.copied += onItsWay;
        },
      },
      { highWaterMark: 1 },
      { highWaterMark: 0 },
    );
    return file.pipeThrough(count);
  }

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

/** The live reservation of a session, held once more; null when it has none. */
export function joinReservation(dir: string, since: number): DiskHold | null {
  const reservation = reservations.get(dir);
  if (reservation === undefined || isLapsed(reservation, since)) return null;
  return new DiskHold(dir, reservation);
}

/** Reserves the whole need of a session, right after `hasRoom` said yes: nothing may be waited for in between. */
export function reserveDisk(dir: string, need: DiskNeed): DiskHold {
  const reservation: Reservation = { need, copied: 0, holders: 0, at: 0, isEnded: false };
  reservations.set(dir, reservation);
  return new DiskHold(dir, reservation);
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
