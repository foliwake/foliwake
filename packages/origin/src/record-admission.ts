// How much of large release records one server process reads and parses at the same time, for all its sites. A record
// at the limit of 12 MiB holds about 52 MiB while it is parsed, and requests for many versions can come together: a
// cache bounds what stays, not what is on its way. A read that finds no room waits for it, in order of arrival, and
// is refused when none came: the caller answers 503, and the process lives.
//
// The size is asked of the store before the bytes are read (readBounded). Only a read that has to wait asks the store
// twice. A store that cannot tell a size first is read, and waits before the bytes are parsed.
//
// The Worker does not come here: its broker and its delivery have limits of their own (read-limits.ts).
import { type Reservation, type WorkShare, createWorkGate } from '@foliwake/eligibility/reader';
import {
  type BoundedReads,
  type GetResult,
  type Store,
  StoreError,
  readBounded,
} from '@foliwake/versioned-repository/store';

import { wholeObjectOf } from './read-limits.js';

const MEBIBYTE = 1024 * 1024;

export interface AdmissionLimits {
  /** Bytes of stored records read and parsed at once; a larger one is read alone. */
  bytesAtOnce: number;
  /** How long a read waits for room. */
  waitMs: number;
}

/** Four records of the largest size at once, about 210 MiB while they are parsed. */
export const RECORD_ADMISSION: AdmissionLimits = { bytesAtOnce: 48 * MEBIBYTE, waitMs: 10_000 };

/** Reads at once; the bytes are the bound that counts. */
const READS_AT_ONCE = 1024;

/** A smaller object needs no room: every record of a small site. */
const SMALL_BYTES = 256 * 1024;

/** An object of a store is never this large where records are; it only makes the question of the size possible. */
const CEILING_BYTES = 1024 * MEBIBYTE;

/** The kinds of objects that grow with a site. */
const GROWING = /^(?:preview\/)?(?:content-releases|code-releases|indexes|sitemaps)\//;

/** No room came in time. */
export class RecordReadsBusy extends StoreError {
  constructor(key: string) {
    super('unavailable', `${key} was not read: this server is reading as many large records as it may. Try again.`);
    this.name = 'RecordReadsBusy';
  }
}

export interface RecordAdmission {
  /** Room for `bytes` now, or null. */
  take(bytes: number): Reservation | null;
  /** Room for `bytes` when there is some; null when none came in time. */
  wait(bytes: number): Promise<Reservation | null>;
}

function takeNow(share: WorkShare, bytes: number): Reservation | null {
  let room: Reservation | null = null;
  const admission = share.request(bytes, (reservation) => (room = reservation));
  if (room === null) admission.withdraw();
  return room;
}

function waitFor(share: WorkShare, bytes: number, waitMs: number): Promise<Reservation | null> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let isAdmitted = false;
    const admission = share.request(bytes, (reservation) => {
      isAdmitted = true;
      if (timer !== null) clearTimeout(timer);
      resolve(reservation);
    });
    if (isAdmitted) return; // at once: nothing to wait for
    timer = setTimeout(() => {
      if (admission.withdraw()) resolve(null);
    }, waitMs);
  });
}

export function createRecordAdmission({ bytesAtOnce, waitMs }: AdmissionLimits = RECORD_ADMISSION): RecordAdmission {
  const share = createWorkGate({ piecesAtOnce: READS_AT_ONCE, bytesAtOnce }).share();
  return {
    take: (bytes) => takeNow(share, bytes),
    wait: (bytes) => waitFor(share, bytes, waitMs),
  };
}

const ofThisProcess = createRecordAdmission();

type Reads = Pick<Store, 'get'> & BoundedReads;

const canTellSize = (store: Reads): boolean => store.readBounded !== undefined || store.getStream !== undefined;

/**
 * Gives the room back after the caller has worked with the bytes: it parses them, or compares their digest, in the
 * same turn of the event loop in which it gets them.
 */
function holdForThisTurn(room: Reservation | null): void {
  if (room !== null) setImmediate(() => room.release());
}

/** A read that `admit` may refuse by the size; null: it did, and nothing was read. */
async function readIf(store: Reads, key: string, admit: (size: number) => boolean): Promise<GetResult | null> {
  let isRefused = false;
  const options = {
    admit: (size: number) => {
      isRefused = !admit(size);
      return !isRefused;
    },
  };
  const read = await readBounded(store, key, CEILING_BYTES, options);
  if (isRefused) return null;
  return wholeObjectOf(read, (size) => new StoreError('unavailable', `${key} is ${size} bytes, too large to read`));
}

async function readWithRoom(store: Reads, key: string, room: Reservation): Promise<GetResult> {
  try {
    const read = await readIf(store, key, (size) => size <= room.bytes);
    if (read === null) throw new StoreError('integrity', `${key} is not the size it was a moment ago`);
    return read;
  } finally {
    holdForThisTurn(room);
  }
}

async function readBySize(store: Reads, key: string, admission: RecordAdmission): Promise<GetResult> {
  let room: Reservation | null = null;
  let needed = 0;
  const admit = (size: number) => {
    needed = size;
    if (size <= SMALL_BYTES) return true;
    room = admission.take(size);
    return room !== null;
  };
  let read: GetResult | null;
  try {
    read = await readIf(store, key, admit);
  } finally {
    holdForThisTurn(room);
  }
  if (read !== null) return read;
  return readWithRoom(store, key, await roomFor(key, needed, admission));
}

async function roomFor(key: string, bytes: number, admission: RecordAdmission): Promise<Reservation> {
  const room = await admission.wait(bytes);
  if (room === null) throw new RecordReadsBusy(key);
  return room;
}

/** For a store that tells no size: the bytes are there, and only their parsing waits. */
async function readThenAdmit(store: Reads, key: string, admission: RecordAdmission): Promise<GetResult> {
  const read = await store.get(key);
  if (read.status !== 'ok' || read.body.byteLength <= SMALL_BYTES) return read;
  holdForThisTurn(await roomFor(key, read.body.byteLength, admission));
  return read;
}

/**
 * The whole reads of a store, those of growing records admitted. Work with the bytes in the turn they arrive in: the
 * room is given back after it. Reads of anything else go to the store as they are.
 */
export function admittedReads(store: Reads, admission: RecordAdmission = ofThisProcess): Pick<Store, 'get'> {
  const read = canTellSize(store) ? readBySize : readThenAdmit;
  return { get: (key) => (GROWING.test(key) ? read(store, key, admission) : store.get(key)) };
}
