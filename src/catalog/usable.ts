// The one check of an item before a page may use it (docs/contracts/media-catalog.md §6.1): it is not in the trash and
// of a kind that the place takes, and a picture is within the site's limit of an image. A sync, a preview, a
// publication without one, `page check` and `foliwake dev` ask it alike.
import type { AssetProblem, AssetUseKind, BoundAsset } from '../content/page-assets.js';
import { type AssetFacts, boundTo } from './asset-facts.js';
import { isAPicture, notAPicture, overLimit, trashedAsset } from './asset-problems.js';
import { PICTURE_KIND } from './rules/kinds.js';

/** Where an item is named, and what counts there. */
export interface AssetWanted {
  reference: string;
  use: AssetUseKind;
  /** The site's limit of an image, in bytes. It says nothing of other files. */
  maxBytes: number;
}

/** The bound version of an item, or why it cannot be used where it is named. */
export function usableAsset(facts: AssetFacts, { reference, use, maxBytes }: AssetWanted): BoundAsset | AssetProblem {
  const { kind, bytes } = facts.version;
  if (facts.isTrashed) return trashedAsset(reference, use);
  if (use === 'file') return kind === PICTURE_KIND ? isAPicture(reference) : boundTo(facts);
  if (kind !== PICTURE_KIND) return notAPicture(reference, facts.version);
  return bytes > maxBytes ? overLimit(reference, bytes, maxBytes) : boundTo(facts);
}
