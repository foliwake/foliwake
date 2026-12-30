// Whether a declared file is already stored and may be relied on (file-layer §6.1 `present`): the object exists with
// the declared size, and a validation receipt says its bytes have that SHA-256 and passed the format's current
// check. An object without one is read now, streamed and hashed whole, its format checked on what the check reads
// (its head, or the whole file, at most WHOLE_VALIDATION_MAX: in memory for a `whole` format, in ranged windows for a
// `stream` one), and only then is the receipt written: a receipt never certifies bytes nobody hashed, nor a `stream`
// format by its head alone. A `stream` object is read only while its check runs (check-pool/), hashing included, so the
// pool bounds these reads too, and its signal ends them. With FOLIWAKE_VERIFY_EXISTING=1 a receipt is not trusted.
//
// A large `stream` object (check-format.ts isLargeStream) is never checked here: its check takes minutes. Without its
// receipt it is `unverified`, and nobody may report it as stored and checked, send it out or bring it into a release.
// Its check runs apart from requests (large-checks.ts), through checkLarge.
// Its receipt is trusted with FOLIWAKE_VERIFY_EXISTING=1 too. All of this holds for a large file that is only
// downloaded as well: it has no check, but only a hash of the whole object can say what a lost receipt said.
import { piecesOf } from '@foliwake/versioned-repository/store';

import { unlessAborted } from '../../shared/idle-watch.js';
import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import { checkStoredFile, getWhole } from '../../store/whole-reads.js';
import { type ByteReader, bytesReader, bytesToCheck } from '../byte-reader.js';
import { type ByteSource, memorySource, streamedSource } from '../byte-source.js';
import { type CheckRun, checkFormat, checkWhole, uncheckableProblem } from '../check-format.js';
import { CheckLimit } from '../check-pool/limit.js';
import type { FileFacts } from '../facts.js';
import type { FileCheck } from '../kinds.js';
import { largeCheckDeadlineMs } from '../limits.js';
import { type BodyBudget, heldByCheck } from './body-budget.js';
import { withWayOut } from './catalog-files.js';
import { type UploadContext, isReadApart } from './context.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { hasReceipt, writeReceipt } from './receipts.js';

/** What the store has of a declared file. */
export type StoredState =
  | { status: 'present' }
  | { status: 'missing' }
  /** A large object with the declared size and no receipt: nothing says its bytes passed the whole check. */
  | { status: 'unverified' }
  /** `fix`: what to do about it, where the file's own check says so. */
  | { status: 'refused'; refusal: Refusal; fix?: string | undefined };

/** Why a stored object is refused, with its check's advice. */
type StoredProblem = Refusal & { fix?: string };

const DIFFERENT: Refusal = {
  code: 'FILE_STORED_DIFFERENT',
  message: 'The store holds other bytes under this hash; report it to the operator.',
};

/** The object's size, or null when it is missing (a store without `head` is read whole). */
async function storedSize(store: Store, key: string): Promise<number | null> {
  if (store.head) {
    const found = await store.head(key);
    return found.status === 'ok' ? found.size : null;
  }
  const found = await getWhole(store, key);
  return found.status === 'ok' ? found.body.byteLength : null;
}

// Collects the first `length` bytes of a stream, then stops reading it.
async function leadingOf(stream: ReadableStream<Uint8Array>, length: number, signal?: AbortSignal): Promise<Buffer> {
  const pieces: Uint8Array[] = [];
  let have = 0;
  for await (const piece of piecesOf(stream, signal)) {
    pieces.push(piece);
    have += piece.byteLength;
    if (have >= length) break;
  }
  return Buffer.concat(pieces).subarray(0, length);
}

/** The first `length` bytes of a stored object (a range where the store honours one). */
async function readLeading(store: Store, key: string, length: number, signal?: AbortSignal): Promise<Buffer> {
  if (length === 0) return Buffer.alloc(0);
  if (!store.getStream) {
    const found = await getWhole(store, key);
    return found.status === 'ok' ? found.body.subarray(0, length) : Buffer.alloc(0);
  }
  const found = await store.getStream(key, { range: `bytes=0-${length - 1}`, ...signalOf(signal) });
  return found.status === 'ok' ? leadingOf(found.stream, length, signal) : Buffer.alloc(0);
}

const signalOf = (signal: AbortSignal | undefined) => (signal ? { signal } : {});

// One range of a stored object; a store that sends anything but that range is an error, never a fault of the file.
async function* rangeOf(
  store: Store,
  key: string,
  { offset, length, signal }: { offset: number; length: number; signal: AbortSignal | undefined },
): AsyncIterable<Uint8Array> {
  const found = await store.getStream?.(key, { range: `bytes=${offset}-${offset + length - 1}`, ...signalOf(signal) });
  if (found?.status !== 'ok') throw new StoreError('unavailable', `read ${key}: no bytes at ${offset}`);
  if (!found.contentRange?.startsWith(`bytes ${offset}-${offset + length - 1}/`)) {
    await found.stream.cancel().catch(() => {});
    throw new StoreError('unsupported', `read ${key}: this store does not answer byte ranges`);
  }
  yield* piecesOf(found.stream, signal);
}

/** The stored object as a source: one ranged read per window, or, on a store without streams, the object read whole. */
function storedSource(store: Store, file: DeclaredFile): ByteSource {
  if (store.getStream) {
    return streamedSource(file.bytes, (offset, length, signal) => rangeOf(store, file.key, { offset, length, signal }));
  }
  let whole: Promise<ByteSource> | undefined;
  const readWhole = async (): Promise<ByteSource> => {
    const found = await getWhole(store, file.key);
    if (found.status !== 'ok') throw new StoreError('unavailable', `read ${file.key}: it is gone`);
    return memorySource(found.body);
  };
  return {
    size: file.bytes,
    readInto: async (offset, target) => (await (whole ??= readWhole())).readInto(offset, target),
  };
}

/**
 * Whether the object's bytes are known to have the SHA-256 of its key: only when the caller itself just wrote them
 * under that hash. Anything else is `unknown` and hashed.
 */
export type KnownBytes = 'written-now' | 'unknown';

/** The object was read whole, and its bytes do not have the SHA-256 its key names. */
class StoredDifferent extends Error {}

// A read that ended without all the bytes: the object went away meanwhile, or the store cut it short. That says nothing
// about its bytes, so it is an error of the store, never a refusal.
const incomplete = ({ key }: DeclaredFile) => new StoreError('unavailable', `read ${key}: it is gone or was cut short`);

// The object hashed whole (unless its `bytes` are known), then what its format's check holds in memory, read; throws
// StoredDifferent, or an error of the store when a read gives less than the object.
async function readStored(
  store: Store,
  file: DeclaredFile,
  { signal, bytes = 'unknown' }: { signal?: AbortSignal | undefined; bytes?: KnownBytes },
): Promise<ByteReader> {
  if (bytes === 'unknown') {
    const read = await checkStoredFile(store, file.key, `sha256:${file.sha256}`, null, { signal }); // never an ETag
    const isWhole = read.status !== 'missing' && read.read === file.bytes;
    if (!isWhole) throw incomplete(file);
    if (read.status === 'different') throw new StoredDifferent();
  }
  const needed = bytesToCheck(file.format, file.bytes);
  const loaded = await readLeading(store, file.key, needed, signal);
  if (loaded.length !== needed) throw incomplete(file);
  return bytesReader(loaded, file.bytes);
}

/** Runs `work` for at most the time a file of this size has, or until `run` ends it, whether it ever settles or not. */
export async function inCheckTime<T>(
  file: DeclaredFile,
  { signal, deadlineMs = largeCheckDeadlineMs(file.bytes) }: CheckRun,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = new CheckLimit(deadlineMs, signal);
  try {
    return await unlessAborted(work(limit.signal), limit.signal);
  } finally {
    limit.release();
  }
}

// The check of a stored object, all its reads included: on the check pool for a `stream` format.
async function checkObject(
  store: Store,
  file: DeclaredFile,
  run: CheckRun,
  bytes: KnownBytes = 'unknown',
): Promise<FileCheck> {
  const named = { format: file.format, label: 'The stored file' };
  if (file.format.validate !== 'stream') {
    const reader = await inCheckTime(file, run, (signal) => readStored(store, file, { signal }));
    return checkFormat(named, reader, null, run);
  }
  const before = async (signal: AbortSignal): Promise<FileCheck | null> => {
    const head = file.format.check(await readStored(store, file, { signal, bytes }), named.label);
    return head.ok ? null : head;
  };
  return checkWhole(named, storedSource(store, file), run, before);
}

/** What a check of a stored object found: why it is refused, or the facts its bytes fix (none for most formats). */
type StoredCheck = { problem: StoredProblem } | { problem: null; facts: FileFacts | undefined };

/** The stored object hashed whole, then the format's check over what it reads. */
async function checkNow(store: Store, file: DeclaredFile, run: CheckRun = {}): Promise<StoredCheck> {
  const uncheckable = uncheckableProblem(file.format, 'The stored file', file.bytes);
  if (uncheckable) return { problem: uncheckable }; // before the object is read
  const checked = await outcomeOf(checkObject(store, file, run));
  return checked.problem ? { problem: { ...checked.problem, ...withWayOut(file, checked.problem) } } : checked;
}

/** Why a large object is refused, and the mark of that object: another one under its key has another mark. */
export type LargeProblem = { refusal: Refusal; revision: string | null };

/** The check of a large `stream` object, outside any request: minutes of reading and checking (large-checks.ts). */
export async function checkLarge(
  store: Store,
  file: DeclaredFile,
  run: CheckRun,
  bytes: KnownBytes,
): Promise<LargeProblem | null> {
  const noted = notingRevision(store);
  const { problem } = await outcomeOf(checkObject(noted.store, file, run, bytes));
  if (problem === null) return null;
  return { refusal: { code: problem.code, message: problem.message }, revision: noted.revision() };
}

/** The store, and the mark of the object that the first read of it found. */
function notingRevision(store: Store) {
  let revision: string | null = null;
  const { getStream } = store;
  if (!getStream) return { store, revision: () => revision };
  const noting: NonNullable<Store['getStream']> = async (key, options) => {
    const found = await getStream.call(store, key, options);
    if (found.status === 'ok') revision ??= found.token;
    return found;
  };
  return { store: { ...store, getStream: noting }, revision: () => revision };
}

/** The mark of the object that is stored now; null when there is none, or the store gives none. */
export async function revisionOf(store: Store, key: string, signal: AbortSignal): Promise<string | null> {
  const found = await store.getStream?.(key, { range: 'bytes=0-0', signal });
  if (found?.status !== 'ok') return null;
  void found.stream.cancel().catch(() => {});
  return found.token;
}

async function outcomeOf(checking: Promise<FileCheck>): Promise<StoredCheck> {
  try {
    const checked = await checking;
    if (checked.ok) return { problem: null, facts: checked.facts };
    return { problem: { code: checked.code, message: checked.message, fix: checked.fix } };
  } catch (error) {
    if (error instanceof StoredDifferent) return { problem: DIFFERENT };
    throw error;
  }
}

/** What the store keeps in memory of an object while it sends it, or any range of it: nothing, or the whole object. */
export async function heldByRead(store: Store, file: DeclaredFile): Promise<number> {
  if (store.heldByStream) return store.heldByStream(file.key);
  return store.getStream ? 0 : file.bytes;
}

/** What a read of a stored object holds beside what its store does, and how long it may wait for room. */
interface StoredReading {
  more?: number;
  run?: CheckRun | undefined;
}

/**
 * Runs `work`, which reads the stored object, with what the store holds of it and `more` bytes in the budget. It waits
 * for room as long as a check of the file may take.
 */
export async function readingStored<T>(
  { store, bodies }: { store: Store; bodies: BodyBudget },
  file: DeclaredFile,
  { more = 0, run = {} }: StoredReading,
  work: () => Promise<T>,
): Promise<T> {
  let release = () => {};
  let isOver = false;
  const take = async (signal: AbortSignal): Promise<void> => {
    const taken = await bodies.reserveWhenFree(more + (await heldByRead(store, file)), signal);
    // The wait may have been given up in the moment there was room.
    if (isOver) taken();
    else release = taken;
  };
  try {
    await inCheckTime(file, run, take);
    return await work();
  } finally {
    isOver = true;
    release();
  }
}

/** What the store of a request has of `file` (storedState), its check within the budget of the process. */
export const storedOf = ({ site, settings, run, bodies }: UploadContext, file: DeclaredFile): Promise<StoredState> =>
  storedState(site.store, file, settings.verifyExisting, run, bodies);

/** What the store has of `file`; a stored object checked now gets its receipt. A large one only has it or not. */
export async function storedState(
  store: Store,
  file: DeclaredFile,
  verifyExisting: boolean,
  run?: CheckRun,
  bodies?: BodyBudget,
): Promise<StoredState> {
  const size = await inCheckTime(file, run ?? {}, () => storedSize(store, file.key));
  if (size === null) return { status: 'missing' };
  if (size !== file.bytes) return { status: 'refused', refusal: DIFFERENT };
  const isApart = isReadApart(file, run);
  if ((isApart || !verifyExisting) && (await hasReceipt(store, file))) return { status: 'present' };
  if (isApart) return { status: 'unverified' };
  const check = () => checkNow(store, file, run);
  const reading = { more: heldByCheck(file), run };
  const checked = await (bodies ? readingStored({ store, bodies }, file, reading, check) : check());
  if (checked.problem) {
    const { code, message, fix } = checked.problem;
    return { status: 'refused', refusal: { code, message }, fix };
  }
  await inCheckTime(file, run ?? {}, () => writeReceipt(store, file, checked.facts));
  return { status: 'present' };
}
