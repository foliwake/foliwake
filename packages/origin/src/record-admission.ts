// How much of large release records one server process reads and parses at the same time, for all its sites. A record
// at the limit of 12 MiB holds about 52 MiB while it is parsed, and requests for many versions can come together: a
// cache bounds what stays, not what is on its way. A read that finds no room waits for it, in order of arrival, and
// is refused when none came: the caller answers 503, and the process lives.
//
// The size is asked of the store before the bytes are read (readBounded). Only a read that has to wait asks the store
// twice. A store that cannot tell a size first, or whose answers do not, is read as before, and waits before the bytes
// are parsed.
//
// The Worker does not come here: its broker and its delivery have limits of their own (read-limits.ts).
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

/** Room held by one read; `release` gives it back, once. */
export interface Room {
  readonly bytes: number;
  release(): void;
}

export interface RecordAdmission {
  /** Room for `bytes` now, or null: none is free, or others wait for it. */
  take(bytes: number): Room | null;
  /** Room for `bytes` when there is some; null when none came in time. */
  wait(bytes: number): Promise<Room | null>;
}

interface Waiting {
  bytes: number;
  admitted: (room: Room) => void;
}

export function createRecordAdmission({ bytesAtOnce, waitMs }: AdmissionLimits = RECORD_ADMISSION): RecordAdmission {
  const queue: Waiting[] = [];
  let held = 0;
  let rooms = 0;

  const isFree = (bytes: number): boolean => rooms === 0 || held + bytes <= bytesAtOnce;

  function hold(bytes: number): Room {
    held += bytes;
    rooms += 1;
    let isHeld = true;
    const release = () => {
      if (!isHeld) return;
      isHeld = false;
      held -= bytes;
      rooms -= 1;
      admitWaiting();
    };
    return { bytes, release };
  }

  // In order of arrival: a large record is not overtaken by small ones that keep coming.
  function admitWaiting(): void {
    while (queue.length > 0 && isFree(queue[0].bytes)) {
      const { bytes, admitted } = queue.shift()!;
      admitted(hold(bytes));
    }
  }

  const take = (bytes: number): Room | null => (queue.length === 0 && isFree(bytes) ? hold(bytes) : null);

  function wait(bytes: number): Promise<Room | null> {
    const room = take(bytes);
    if (room !== null) return Promise.resolve(room);
    return new Promise((resolve) => {
      const waiting: Waiting = {
        bytes,
        admitted: (found) => {
          clearTimeout(timer);
          resolve(found);
        },
      };
      const leave = () => {
        queue.splice(queue.indexOf(waiting), 1);
        admitWaiting(); // the next one may need less
        resolve(null);
      };
      const timer = setTimeout(leave, waitMs);
      queue.push(waiting);
    });
  }

  return { take, wait };
}

const ofThisProcess = createRecordAdmission();

type Reads = Pick<Store, 'get'> & BoundedReads;

const canTellSize = (store: Reads): boolean => store.readBounded !== undefined || store.getStream !== undefined;

/**
 * Gives the room back after the caller has worked with the bytes: it parses them, or compares their digest, in the
 * same turn of the event loop in which it gets them.
 */
function holdForThisTurn(room: Room | null): void {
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

async function readWithRoom(store: Reads, key: string, room: Room): Promise<GetResult> {
  try {
    const read = await readIf(store, key, (size) => size <= room.bytes);
    if (read === null) throw new StoreError('integrity', `${key} is not the size it was a moment ago`);
    return read;
  } finally {
    holdForThisTurn(room);
  }
}

/** Stores whose answers did not tell a size, seen so far: they are not asked for it again. */
const tellNoSize = new WeakSet<Reads>();

/** One read by its size; `silent`: the store failed before it told one. */
async function readOnce(store: Reads, key: string, admission: RecordAdmission) {
  const asked: { size: number | null; room: Room | null } = { size: null, room: null };
  const admit = (size: number) => {
    asked.size = size;
    if (size <= SMALL_BYTES) return true;
    asked.room = admission.take(size);
    return asked.room !== null;
  };
  try {
    return { read: await readIf(store, key, admit), size: asked.size ?? 0 };
  } catch (error) {
    if (asked.size === null) return 'silent' as const;
    throw error;
  } finally {
    holdForThisTurn(asked.room);
  }
}

async function readBySize(store: Reads, key: string, admission: RecordAdmission): Promise<GetResult> {
  if (tellNoSize.has(store)) return readThenAdmit(store, key, admission);
  const once = await readOnce(store, key, admission);
  if (once === 'silent') return readAsBefore(store, key, admission);
  if (once.read !== null) return once.read;
  return readWithRoom(store, key, await roomFor(key, once.size, admission));
}

/** The store is down, or tells no size: a plain read says which, in its own words. */
async function readAsBefore(store: Reads, key: string, admission: RecordAdmission): Promise<GetResult> {
  const read = await readThenAdmit(store, key, admission);
  tellNoSize.add(store);
  return read;
}

async function roomFor(key: string, bytes: number, admission: RecordAdmission): Promise<Room> {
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
