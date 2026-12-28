// The file of one version on its way out of the site's store, in pieces: it may have any size, so it is never held
// whole (docs/contracts/media-catalog.md §8). Every failure ends in OriginalUnavailable, as of ./asset-objects.ts.
import { createHash } from 'node:crypto';

import { piecesOf } from '@foliwake/versioned-repository/store';

import type { AssetVersion } from '../content/page-assets.js';
import type { Store } from '../store/types.js';
import { OriginalUnavailable, asked, objectKeyOf } from './asset-objects.js';

type StreamedVersion = Pick<AssetVersion, 'sha256' | 'ext' | 'class' | 'bytes'>;

/**
 * The pieces of `stream`, the last of them only when all together hash to the version. So nobody is given a whole file
 * of other bytes, and a file of one piece is checked before anything of it is passed on.
 */
async function* checkedPieces(stream: ReadableStream<Uint8Array>, sha256: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  let held: Uint8Array | null = null;
  for await (const piece of piecesOf(stream, signal)) {
    if (held !== null) yield held;
    hash.update(piece);
    held = piece;
  }
  if (hash.digest('hex') !== sha256) throw new OriginalUnavailable('other');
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
  if (found.size === version.bytes) return checkedPieces(found.stream, version.sha256, signal);
  await found.stream.cancel().catch(() => {});
  throw new OriginalUnavailable('other');
}
