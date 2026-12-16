// Serving one slice of a large indexed file (slices.ts). A slice is kept by caches for a year and is not hashed, so
// nothing is answered from a remembered size alone:
//
//   200, 304, 412   after one ranged read in which the store named exactly this span, its length and the file's size,
//                   and sent exactly that many bytes; for a HEAD too
//   404             when the file has no such slice, by a size that the store stated with an answer to a range, asked
//                   for by this very request
//   503             whatever else the store does
//
// The memory of sizes also decides whether a file is sent whole (assets.ts), and an object that is cut short for a
// while must not decide that for the time after its repair. So a size enters it from here only with an exact read of a
// slice, which proves a large file, and leaves it after a failed read and after a 404 for a slice past the end.
//
// Nothing here is offered to the origin's response cache.
import { countedStream, refuseOverCeiling } from './asset-streams.js';
import { type SliceAddress, sliceAddressOf } from './asset-urls.js';
import { eligibleMediaKey } from './eligibility.js';
import { NotFound, Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import {
  type OpenedPart,
  type OpenedSpan,
  dropPart,
  isByteCount,
  openExactPart,
  openSpan,
  orUnavailable,
  sizeByMetadata,
} from './ranges-only-assets.js';
import { type Exchange, send } from './responses.js';
import { type ByteSpan, SLICE_BYTES, sliceAnswer, sliceSpan } from './slices.js';

const ONE_BYTE_PART = /^bytes (\d+)-(\d+)\/(\d+)$/;

/** The file's size as one byte of it, or its refusal, states it; null when the answer proves none. */
function statedSize(opened: OpenedSpan, start: number): number | null {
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
async function provedSize(state: HandlerState, { key, n }: SliceAddress): Promise<number> {
  const start = n * SLICE_BYTES;
  const opened = await openSpan(state, key, { start, end: start });
  if (opened.status === 'ok') dropPart(opened);
  const size = statedSize(opened, start);
  if (size === null) throw new Unavailable(`asset ${key}: the store does not prove its size at byte ${start}`);
  return size;
}

/** The span of a slice and the size it was decided by. "No such slice" is said only by a size proved here. */
async function spanOf(state: HandlerState, address: SliceAddress): Promise<{ span: ByteSpan; size: number } | null> {
  const size = state.assetSizes.get(address.key) ?? (await sizeByMetadata(state, address.key));
  const span = sliceSpan(address.n, size);
  if (span !== null) return { span, size };
  const proved = await provedSize(state, address);
  const provedSpan = sliceSpan(address.n, proved);
  return provedSpan === null ? null : { span: provedSpan, size: proved };
}

/** The bytes of an opened part, whole: they are held to their number before any header is sent. */
async function bytesOfPart(opened: OpenedPart, key: string): Promise<Buffer> {
  const bytes = Buffer.alloc(opened.size);
  let length = 0;
  for await (const chunk of countedStream(opened.stream, key, opened.size)) {
    bytes.set(chunk, length);
    length += chunk.length;
  }
  return bytes;
}

async function readSlice(state: HandlerState, address: SliceAddress): Promise<Buffer | null> {
  const { key } = address;
  try {
    const found = await spanOf(state, address);
    if (found === null) {
      state.assetSizes.delete(key);
      return null;
    }
    refuseOverCeiling(state, key, found.size);
    const opened = await openExactPart(state, key, found.span, found.size);
    return await orUnavailable(key, () => bytesOfPart(opened, key));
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
  const listed = await orUnavailable(address.key, () => eligibleMediaKey(state, [address.key]));
  if (listed === null) throw new NotFound();
  const bytes = await readSlice(state, address);
  if (bytes === null) throw new NotFound();
  const answer = sliceAnswer(req.headers, bytes.length);
  send(state, exchange, answer.status, answer.headers, answer.text ?? bytes);
}
