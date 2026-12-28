// The file of one version, or one part of it, on its way out of the site's store, in pieces: it may have any size, so
// it is never held whole (docs/contracts/media-catalog.md §8). Every failure ends in OriginalUnavailable, as of
// ./asset-objects.ts.
import { createHash } from 'node:crypto';

import { contentRangeOf, piecesOf } from '@foliwake/versioned-repository/store';

import type { AssetVersion } from '../content/page-assets.js';
import type { Store } from '../store/types.js';
import { OriginalUnavailable, asked, objectKeyOf, storeFailure } from './asset-objects.js';

type StreamedVersion = Pick<AssetVersion, 'sha256' | 'ext' | 'class' | 'bytes'>;

/** A part of a file: its first and last byte. */
export interface ByteSpan {
  start: number;
  end: number;
}

/** Who reads: `signal` ends the reading, and `moved` is told of each answer and each read that brought something. */
export interface Reading {
  readonly signal: AbortSignal;
  moved(): void;
}

/**
 * The pieces of a stream of the store. A store that fails after its stream began is told as one that fails before it;
 * a reader that went away gets the reason of its signal. An empty piece is no progress and is not passed on.
 */
export async function* storedPieces(
  stream: ReadableStream<Uint8Array>,
  { signal, moved }: Reading,
): AsyncGenerator<Uint8Array> {
  try {
    for await (const piece of piecesOf(stream, signal)) {
      if (piece.byteLength === 0) continue;
      moved();
      yield piece;
    }
  } catch (error) {
    signal.throwIfAborted();
    throw storeFailure(error);
  }
}

/**
 * The pieces of `stream`, the last byte among them only when all together are the file: its count of bytes and its
 * SHA-256. The last piece that holds a byte waits here for that. A piece is passed on only once another byte came after
 * it within the size of the file, so an empty piece at the end or bytes too many never bring the last one out.
 */
async function* checkedPieces(
  stream: ReadableStream<Uint8Array>,
  { sha256, bytes }: Pick<StreamedVersion, 'sha256' | 'bytes'>,
  reading: Reading,
) {
  const hash = createHash('sha256');
  let count = 0;
  let held: Uint8Array | null = null;
  for await (const piece of storedPieces(stream, reading)) {
    count += piece.byteLength;
    if (count > bytes) throw new OriginalUnavailable('other');
    if (held !== null) yield held;
    hash.update(piece);
    held = piece;
  }
  if (count !== bytes || hash.digest('hex') !== sha256) throw new OriginalUnavailable('other');
  if (held !== null) yield held;
}

/** The object of a version opened, whole or the one range of it. Refused unasked when the store cannot send pieces. */
async function openStored(
  store: Pick<Store, 'getStream'>,
  version: StreamedVersion,
  { signal, moved }: Reading,
  range?: string,
) {
  if (store.getStream === undefined) throw new OriginalUnavailable('unstreamed');
  const options = range === undefined ? { signal } : { signal, range };
  const found = await asked(store.getStream(objectKeyOf(version), options));
  moved();
  if (found.status === 'missing') throw new OriginalUnavailable('missing');
  // A part of the file at its size is there to be had, so the object is shorter.
  if (found.status === 'unsatisfiable') throw new OriginalUnavailable('other');
  return found;
}

/** The pieces of a part, exactly as many bytes as it has; they cannot be held to the SHA-256 of the whole file. */
async function* countedPieces(stream: ReadableStream<Uint8Array>, bytes: number, reading: Reading) {
  let count = 0;
  for await (const piece of storedPieces(stream, reading)) {
    count += piece.byteLength;
    if (count > bytes) throw new OriginalUnavailable('other');
    yield piece;
  }
  if (count !== bytes) throw new OriginalUnavailable('cut');
}

/** Asks the store for the part only. One that sends the whole object instead is let go, never read up to the part. */
async function openPart(
  store: Pick<Store, 'getStream'>,
  version: StreamedVersion,
  reading: Reading,
  { start, end }: ByteSpan,
): Promise<AsyncGenerator<Uint8Array>> {
  const found = await openStored(store, version, reading, `bytes=${start}-${end}`);
  const isAsked = found.contentRange?.toLowerCase() === contentRangeOf(start, end, version.bytes);
  if (isAsked) return countedPieces(found.stream, end - start + 1, reading);
  await found.stream.cancel().catch(() => {});
  throw new OriginalUnavailable(found.contentRange === null ? 'unstreamed' : 'other');
}

/**
 * The file of a version, once the store has it at its size; `span`: only that part of it. A part that is the whole
 * file is read and checked as one. Refused before the store is asked when it cannot send a file in pieces. The pieces
 * have to be read, to their end or not: that lets go of the store.
 */
export async function openOriginal(
  store: Pick<Store, 'getStream'>,
  version: StreamedVersion,
  reading: Reading,
  span: ByteSpan | null = null,
): Promise<AsyncGenerator<Uint8Array>> {
  const isPart = span !== null && span.end - span.start + 1 < version.bytes;
  if (isPart) return openPart(store, version, reading, span);
  const found = await openStored(store, version, reading);
  if (found.size === version.bytes) return checkedPieces(found.stream, version, reading);
  await found.stream.cancel().catch(() => {});
  throw new OriginalUnavailable('other');
}

/** How many bytes of the file the store holds in memory while it is sent; 0: a few pieces, whatever its size. */
export async function heldByOriginal(store: Pick<Store, 'heldByStream'>, version: StreamedVersion): Promise<number> {
  return store.heldByStream === undefined ? 0 : asked(store.heldByStream(objectKeyOf(version)));
}
