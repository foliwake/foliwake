// The name of a file of the media catalog that a page links (docs/contracts/media-catalog.md §7.1, `took.name`): the
// last segment of the reference as the author wrote it, and the extension of the version, or the one the author's file
// had when the stored format tells nothing. So a move that leaves the reference as it is leaves the name too.
import { ASSET_SCHEME, type AssetVersion } from './page-assets.js';

/** `asset:voice/intro` and an MP3 → `intro.mp3`; `asset:~<id>` → `<id>.mp3`. */
export function linkedFileName(reference: string, { ext, original }: Pick<AssetVersion, 'ext' | 'original'>): string {
  const name = reference.trim().slice(ASSET_SCHEME.length).replace(/^~/, '');
  return `${name.slice(name.lastIndexOf('/') + 1)}.${original ?? ext}`;
}
