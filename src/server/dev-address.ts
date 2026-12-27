// The address of one request to a dev server, `foliwake dev` or `foliwake dev --remote`, as an origin reads it: an
// asset under an asset prefix (`/news/_fw/media/…`) is its default form (`/media/…`), so one rule sees one address.
import { unprefixedAssetPath } from '@foliwake/release-formats/delivery-paths';
import { isDownloadOnly } from '@foliwake/release-formats/download-only';

import { NotFound, decodeSegments } from './local-code.js';

/** The path of a request URL, in the default form of an asset, and its query. */
export function devAddressOf(url: string | undefined): { rawPath: string; query: URLSearchParams } {
  const sent = url ?? '/';
  const rawPath = unprefixedAssetPath(sent.split(/[?#]/, 1)[0] || '/');
  return { rawPath, query: new URLSearchParams(sent.split('#', 1)[0].split('?')[1] ?? '') };
}

/**
 * The decoded segments of a path. Throws NotFound for an unsafe one, and for one that names a file that is only
 * downloaded (docs/contracts/media-catalog.md §8.1), or something below such a file: no dev server sends one, and no
 * page has a dot in its path, so it is refused before anything is read.
 */
export function servedSegments(rawPath: string): string[] {
  const segments = decodeSegments(rawPath);
  if (segments.some(isDownloadOnly)) throw new NotFound();
  return segments;
}
