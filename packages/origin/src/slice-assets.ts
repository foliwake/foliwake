// Serving one slice of a large indexed file (slices.ts). A slice is kept by caches for a year and is not hashed, so
// nothing is answered from a remembered size alone:
//
//   200, 304, 412   after one ranged read in which the store named exactly this span, its length and the file's size,
//                   and sent exactly that many bytes; for a HEAD too
//   404             when the file has no such slice, by a size that an answer to a range has stated
//   503             whatever else the store does; the remembered size is then forgotten
//
// Nothing here is offered to the origin's response cache.
import { countedStream, openOrFail, refuseOverCeiling } from './asset-streams.js';
import { type SliceAddress, sliceAddressOf } from './asset-urls.js';
import { eligibleMediaKey } from './eligibility.js';
import { NotFound, Unavailable } from './errors.js';
import type { AssetSize, HandlerState } from './handler-state.js';
import {
  type OpenedPart,
  assetSize,
  confirmAssetSize,
  dropPart,
  isByteCount,
  openExactPart,
} from './ranges-only-assets.js';
import { type Exchange, send } from './responses.js';
import { type ByteSpan, SLICE_BYTES, sliceAnswer, sliceSpan } from './slices.js';

const ONE_BYTE_PART = /^bytes (\d+)-(\d+)\/(\d+)$/;

/** The file's size as one byte of it, or its refusal, states it; null when the answer proves none. */
function statedSize(opened: Awaited<ReturnType<typeof openOrFail>>, start: number): number | null {
  if (opened.status === 'unsatisfiable') {
    const { totalFrom, totalSize } = opened;
    const isProved = totalFrom === 'refusal' && isByteCount(totalSize) && totalSize <= start;
    return isProved ? totalSize : null;
  }
  const [, first, last, total] = ONE_BYTE_PART.exec(opened.contentRange ?? '') ?? [];
  const isAskedByte = first === String(start) && last === first && opened.size === 1;
  const size = Number(total);
  return isAskedByte && isByteCount(size) && size > start ? size : null;
}

/** Asks the store for one byte where the slice would start: its answer says how long the file is. */
async function confirmedSize(state: HandlerState, { key, n }: SliceAddress): Promise<AssetSize> {
  const { assetStreams } = state;
  if (!assetStreams) throw new Unavailable(`asset ${key}: this origin cannot read a part of a file`);
  const start = n * SLICE_BYTES;
  const opened = await openOrFail(assetStreams, key, `bytes=${start}-${start}`);
  if (opened.status === 'ok') dropPart(opened);
  const size = statedSize(opened, start);
  if (size === null) throw new Unavailable(`asset ${key}: the store does not prove its size at byte ${start}`);
  return confirmAssetSize(state, key, size);
}

/** The span of a slice and the size it was decided by. No slice by an unproved size: the size is proved first. */
async function spanOf(state: HandlerState, address: SliceAddress): Promise<{ span: ByteSpan; size: number } | null> {
  const size = await assetSize(state, address.key);
  const span = sliceSpan(address.n, size.bytes);
  if (span !== null) return { span, size: size.bytes };
  if (size.isConfirmed) return null;
  const proved = await confirmedSize(state, address);
  const provedSpan = sliceSpan(address.n, proved.bytes);
  return provedSpan === null ? null : { span: provedSpan, size: proved.bytes };
}

/** The bytes of an opened part, whole: they are held to their number before any header is sent. */
async function bytesOfPart(opened: OpenedPart, key: string): Promise<Buffer> {
  const bytes = Buffer.alloc(opened.size);
  let length = 0;
  try {
    for await (const chunk of countedStream(opened.stream, key, opened.size)) {
      bytes.set(chunk, length);
      length += chunk.length;
    }
  } catch (error) {
    if (error instanceof Unavailable) throw error;
    throw new Unavailable(`asset ${key}: a part broke off: ${String(error)}`, { cause: error });
  }
  return bytes;
}

async function readSlice(state: HandlerState, address: SliceAddress): Promise<Buffer | null> {
  const { key } = address;
  try {
    const found = await spanOf(state, address);
    if (found === null) return null;
    refuseOverCeiling(state, key, found.size);
    const opened = await openExactPart(state, key, found.span, found.size);
    return await bytesOfPart(opened, key);
  } catch (error) {
    // Whatever failed, the size may be what was wrong: it is asked for again.
    state.assetSizes.delete(key);
    throw error;
  }
}

/** GET/HEAD of an address below an indexed file, on a live origin that offers slices. */
export async function serveSlice(state: HandlerState, exchange: Exchange): Promise<void> {
  const { req } = exchange;
  const address = sliceAddressOf(req.url ?? '');
  if (address === null) throw new NotFound();
  const listed = await eligibleMediaKey(state, [address.key]);
  if (listed === null) throw new NotFound();
  const bytes = await readSlice(state, address);
  if (bytes === null) throw new NotFound();
  const answer = sliceAnswer(req.headers, bytes.length);
  send(state, exchange, answer.status, answer.headers, answer.text ?? bytes);
}
