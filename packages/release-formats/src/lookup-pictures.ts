// The pictures in the records of a lookup (docs/contracts/releases-delivery.md §3.10). The source names an item of the
// media catalog, `asset:<path>`; a record shows the public files of the version that was current at the preview. The
// version object keeps what each name became, so the same records can be made again without asking the catalog.
import { exactMembers, isCount } from './lookup-checks.js';

/** One width of a picture. */
export interface LookupPictureSource {
  src: string;
  width: number;
}

/** What a record has in the place of the name. */
export interface LookupPicture {
  /** The largest file: `/media/<sha256>.<ext>` on the site's own host. */
  src: string;
  /** Every width, the smallest first; empty for a vector picture, whose one file is for every size. */
  srcset: LookupPictureSource[];
  type: string;
  width: number;
  height: number;
}

/** A name of the source, the version of the item it meant, and its picture. */
export interface LookupMedia {
  reference: string;
  version: string;
  picture: LookupPicture;
}

const MEDIA_ADDRESS = /^\/(media\/[0-9a-f]{64}\.(?:avif|gif|jpe?g|png|svg|webp))$/;
/** An address of the same host, or of a CDN that resizes. */
const SOURCE_ADDRESS = /^(?:\/|https:\/\/)[^\s"'<>\\]{1,2000}$/;
const IMAGE_TYPE = /^image\/[a-z0-9.+-]{1,40}$/;
const ITEM_VERSION = /^[a-z0-9_]{1,64}@[1-9][0-9]{0,9}$/;

const isSide = (value: unknown): value is number => isCount(value) && value > 0;

function parsedSource(value: unknown): LookupPictureSource | null {
  const source = exactMembers(value, ['src', 'width']);
  if (source === null || typeof source.src !== 'string' || !SOURCE_ADDRESS.test(source.src)) return null;
  return isSide(source.width) ? { src: source.src, width: source.width } : null;
}

function parsedPicture(value: unknown): LookupPicture | null {
  const picture = exactMembers(value, ['height', 'src', 'srcset', 'type', 'width']);
  if (picture === null || !isSide(picture.width) || !isSide(picture.height) || !Array.isArray(picture.srcset))
    return null;
  const { src, type, width, height } = picture;
  if (typeof src !== 'string' || !MEDIA_ADDRESS.test(src)) return null;
  if (typeof type !== 'string' || !IMAGE_TYPE.test(type)) return null;
  const srcset = picture.srcset.map(parsedSource);
  return srcset.includes(null) ? null : { src, srcset: srcset as LookupPictureSource[], type, width, height };
}

function parsedEntry(value: unknown): LookupMedia | null {
  const entry = exactMembers(value, ['picture', 'reference', 'version']);
  const picture = entry === null ? null : parsedPicture(entry.picture);
  if (entry === null || picture === null) return null;
  const { reference, version } = entry;
  if (typeof reference !== 'string' || typeof version !== 'string' || !ITEM_VERSION.test(version)) return null;
  return { reference, version, picture };
}

/** The `media` of a version object: each name once, sorted; null when it is not one. */
export function parseLookupMedia(value: unknown): LookupMedia[] | null {
  if (!Array.isArray(value)) return null;
  const entries = value.map(parsedEntry);
  if (entries.includes(null)) return null;
  const media = entries as LookupMedia[];
  return media.every((entry, i) => i === 0 || media[i - 1]!.reference < entry.reference) ? media : null;
}

/** The store keys of the public files of these pictures, each once. What only a CDN makes has none. */
export function lookupMediaKeys(media: readonly LookupMedia[]): string[] {
  const addresses = media.flatMap(({ picture }) => [picture.src, ...picture.srcset.map(({ src }) => src)]);
  const keys = addresses.flatMap((address) => MEDIA_ADDRESS.exec(address)?.[1] ?? []);
  return [...new Set(keys)].sort();
}
