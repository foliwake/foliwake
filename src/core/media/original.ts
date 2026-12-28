// The file of one version of an item, of any kind (docs/contracts/media-catalog.md §8, §9): asked for by item and
// version, never by hash, and read only after the access check of `media.get`.
import {
  type ByteSpan,
  type ItemVersion,
  OriginalUnavailable,
  type Reading,
  isPictureVersion,
  heldByOriginal,
  openOriginal,
  readOriginal,
} from '../../catalog/index.js';
import { playedTypeOf } from '../../files/kinds.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import type { CoreContext } from '../trpc.js';
import { openMedia } from './access.js';
import { requireItem, requireVersion } from './lookup.js';

export interface OriginalRequest {
  site: string;
  /** The id of the item, which a rename never changes. */
  item: string;
  version: number;
}

/** A file the caller may read, before the store is asked for it. */
export interface OriginalFile {
  /** A name to save it under. */
  name: string;
  bytes: number;
  /** Names these bytes: their SHA-256. */
  etag: string;
  isPicture: boolean;
  /** The media type of a recording or a video, which a player may have; null for any other file. */
  playedAs: string | null;
  /** How many of its bytes are in memory at once while it is sent, when the store says that this may be many. */
  held(): Promise<number>;
  /** Its bytes in pieces, or those of one part of it, for as long as somebody reads them. */
  open(reading: Reading, span: ByteSpan | null): Promise<AsyncGenerator<Uint8Array>>;
}

export async function findOriginal(ctx: CoreContext, request: OriginalRequest): Promise<OriginalFile> {
  const media = await openMedia(ctx, request.site, 'read');
  const { state } = await media.catalog.read();
  const item = requireItem(media, state, `~${request.item}`, 'read');
  const version = requireVersion(item, request.version);
  return {
    name: fileNameOf(item.path, version),
    bytes: version.bytes,
    etag: `"${version.sha256}"`,
    isPicture: isPictureVersion(version),
    playedAs: playedTypeOf(`.${version.ext}`),
    held: () => refusing(() => heldByOriginal(media.store, version), undefined),
    open: (reading, span) => refusing(() => openOriginal(media.store, version, reading, span), reading.signal),
  };
}

/**
 * `signs/left-arm`, version 2 → `left-arm-v2.png`; a file that is only downloaded has the extension its author's file
 * had. A path holds `a-z 0-9 _ - /` only, so the name is safe anywhere.
 */
const fileNameOf = (path: string, { n, ext, original = ext }: ItemVersion): string =>
  `${path.split('/').at(-1)}-v${n}.${original}`;

/** The original of a picture the caller may read, whole; refused when the store lost it or holds other bytes. */
export const originalBytes = (store: Store, version: ItemVersion, signal?: AbortSignal): Promise<Buffer> =>
  refusing(() => readOriginal(store, version, signal), signal);

async function refusing<T>(read: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  try {
    return await read();
  } catch (error) {
    signal?.throwIfAborted();
    throw error instanceof OriginalUnavailable ? originalRefusal(error) : error;
  }
}

/** Missing or damaged is a "no" for this file; a storage that did not answer may answer later. */
export function originalRefusal({ why, message }: OriginalUnavailable) {
  const text = `The file cannot be read: ${message}.`;
  if (why === 'download') return refusal('MEDIA_KIND_UNSUPPORTED', 'refused', text);
  if (why === 'unstreamed') return refusal('FILE_NOT_STREAMED', 'unavailable', text);
  if (why === 'unread' || why === 'cut') return refusal('MEDIA_ORIGINAL_UNREAD', 'unavailable', text);
  return refusal('MEDIA_ORIGINAL_MISSING', 'not_found', text);
}
