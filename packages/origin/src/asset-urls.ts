// The URL shapes of public assets, shared by the origin (assets.ts) and the Worker's cache in front of it
// (packages/worker-origin/src/asset-response.js). One definition, so that the cache can never answer a URL
// the origin refuses: a divergence here would be a leak.
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import { unprefixedAssetPath } from '@foliwake/release-formats/delivery-paths';
import { SITE_FILE } from '@foliwake/release-formats/site-config';

/** The file name of a media file: its SHA-256 and an extension. */
export const MEDIA_FILE_NAME = /^[0-9a-f]{64}\.[a-z0-9]+$/;

/** Files at the root of a code release that are captured but never served. */
export const UNSERVED_CODE_FILES: readonly string[] = Object.freeze([ACCESS_FILE, SITE_FILE]);

/**
 * Folders of a code release that are captured but never served: models and collections are read by the engine only
 * (structured-content.md §5.3), so a field list or a table path of a site is not published as a file.
 */
export const UNSERVED_CODE_FOLDERS: readonly string[] = Object.freeze(['models/', 'collections/']);

/** The same files as path endings (`/access.yaml`, `/site.yaml`). */
export const UNSERVED_ROOT_FILES: readonly string[] = Object.freeze(UNSERVED_CODE_FILES.map((file) => `/${file}`));

export function publicCodeFile(file: string): boolean {
  if (file.split('/').some((part) => !part || part.startsWith('.'))) return false;
  if (UNSERVED_ROOT_FILES.some((ending) => `/${file}`.endsWith(ending))) return false;
  return !UNSERVED_CODE_FOLDERS.some((folder) => file.startsWith(folder));
}

const CODE_FILE_URL = /^\/(code\/cd_[0-9a-f]+\/[^?#]+)$/;
const MEDIA_FILE_URL = new RegExp(`^/(media/${MEDIA_FILE_NAME.source.slice(1, -1)})$`);

/** The caching of a committed code or media file: its address names its bytes. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

// The same for the browser that asked; no shared cache keeps a copy.
const BROWSER_ONLY_IMMUTABLE = 'private, max-age=31536000, immutable';

/**
 * The `Cache-Control` sent for a request of `url`. The query string of an asset URL is ignored, so `?x=1`,
 * `?x=2`, … would each become one more copy of the file in a shared cache that keys by the whole URL. A
 * stylesheet may name a font as `font.woff2?v=1`, so such a request is answered and browsers keep the file.
 */
export function cacheControlForUrl<T>(cacheControl: T, url: string): T | string {
  const isSharedImmutable = cacheControl === IMMUTABLE_CACHE_CONTROL;
  return isSharedImmutable && /[?#]/.test(url) ? BROWSER_ONLY_IMMUTABLE : cacheControl;
}

/** The default form of an asset URL under an asset prefix (`/news/_fw/media/…` → `/media/…`). */
export const assetPathOf = unprefixedAssetPath;

// A slice's number: decimal, without leading zeros. Twelve digits are enough for the largest file of the format.
const SLICE_NUMBER = '0|[1-9][0-9]{0,11}';

/** The one word of a slice address that says how its file is cut: slices of 16,384 bytes (slices.ts). */
export const SLICE_SIZE_WORD = '16k';

/**
 * The address of one slice of an indexed file, in its only spelling. Text, because a cache in front of the origin
 * is configured from the same expression.
 */
export const SLICE_ADDRESS_PATTERN = `^/(media/[0-9a-f]{64}\\.fwix)/slice/${SLICE_SIZE_WORD}/(${SLICE_NUMBER})\\.bin$`;

const SLICE_ADDRESS = new RegExp(SLICE_ADDRESS_PATTERN);
const BELOW_INDEXED_FILE = /^(\/media\/[^/]+\.fwix)\//i;

/** Slice `n` (from 0) of the file stored at `key`. */
export interface SliceAddress {
  key: string;
  n: number;
}

/** The slice a request URL names, as it was sent: with a query string it names none. Under an asset prefix too. */
export function sliceAddressOf(url: string): SliceAddress | null {
  const match = SLICE_ADDRESS.exec(assetPathOf(url));
  return match ? { key: match[1]!, n: Number(match[2]) } : null;
}

/**
 * The path of the indexed file that `pathname` lies below, or null. Any spelling, so that every address that only
 * resembles a slice gets the slice route's answer and not that of a page.
 */
export function indexedFileAbove(pathname: string): string | null {
  return BELOW_INDEXED_FILE.exec(pathname)?.[1] ?? null;
}

/**
 * The store key of a public asset URL (`code/cd_…/<file>` or `media/<hash>.<ext>`), or null for anything
 * else, an unserved root file or folder of a code release included; under an asset prefix too. Only a shape:
 * whether the asset may be served is proved by the origin.
 */
export function assetKeyOf(pathname: string): string | null {
  const path = assetPathOf(pathname);
  const match = CODE_FILE_URL.exec(path) ?? MEDIA_FILE_URL.exec(path);
  if (!match) return null;
  const key = match[1]!;
  if (!key.startsWith('code/')) return key;
  return publicCodeFile(key.split('/').slice(2).join('/')) ? key : null;
}
