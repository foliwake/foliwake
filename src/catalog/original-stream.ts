// The file of one version on its way out of the site's store, in pieces: it may have any size, so it is never held
// whole (docs/contracts/media-catalog.md §8). Every failure ends in OriginalUnavailable, as of ./asset-objects.ts.
import { createHash } from 'node:crypto';

import { piecesOf } from '@foliwake/versioned-repository/store';

import type { AssetVersion } from '../content/page-assets.js';
import type { Store } from '../store/types.js';
import { OriginalUnavailable, asked, objectKeyOf, storeFailure } from './asset-objects.js';

type StreamedVersion = Pick<AssetVersion, 'sha256' | 'ext' | 'class' | 'bytes'>;

/**
 * The pieces of a stream of the store. A store that fails after its stream began is told as one that fails before it;
 * a reader that went away gets the reason of `signal`.
 */
export async function* storedPieces(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  try {
    yield* piecesOf(stream, signal);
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
  signal: AbortSignal,
) {
  const hash = createHash('sha256');
  let count = 0;
  let held: Uint8Array | null = null;
  for await (const piece of storedPieces(stream, signal)) {
    if (piece.byteLength === 0) continue;
    count += piece.byteLength;
    if (count > bytes) throw new OriginalUnavailable('other');
    if (held !== null) yield held;
    hash.update(piece);
    held = piece;
  }
  if (count !== bytes || hash.digest('hex') !== sha256) throw new OriginalUnavailable('other');
  if (held !== null) yield held;
}

/**
 * The file of a version, once the store has it at its size. Refused before the store is asked when it cannot send a
 * file in pieces. The pieces have to be read, to their end or not: that lets go of the store.
 */
export async function openOriginal(
  store: Pick<Store, 'getStream'>,
  version: StreamedVersion,
  signal: AbortSignal,
): Promise<AsyncGenerator<Uint8Array>> {
  if (store.getStream === undefined) throw new OriginalUnavailable('unstreamed');
  const found = await asked(store.getStream(objectKeyOf(version), { signal }));
  if (found.status !== 'ok') throw new OriginalUnavailable('missing');
  if (found.size === version.bytes) return checkedPieces(found.stream, version, signal);
  await found.stream.cancel().catch(() => {});
  throw new OriginalUnavailable('other');
}

/** How many bytes of the file the store holds in memory while it is sent; 0: a few pieces, whatever its size. */
export async function heldByOriginal(store: Pick<Store, 'heldByStream'>, version: StreamedVersion): Promise<number> {
  return store.heldByStream === undefined ? 0 : asked(store.heldByStream(objectKeyOf(version)));
}
