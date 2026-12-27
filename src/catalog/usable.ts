// The one check of an item before a page may show it (docs/contracts/media-catalog.md §6.1): it is not in the trash, it
// is a picture, and within the site's limit of an image. A sync, a preview, a publication without one, `page check` and
// `foliwake dev` ask it alike.
import type { AssetProblem, BoundAsset } from '../content/page-assets.js';
import { type AssetFacts, boundTo } from './asset-facts.js';
import { notAPicture, overLimit, trashedAsset } from './asset-problems.js';

const KINDS_SHOWN: ReadonlySet<string> = new Set(['image']);

/** The bound version of an item, or why `reference` cannot show it. `maxBytes`: the site's limit of an image. */
export function usableAsset(facts: AssetFacts, reference: string, maxBytes: number): BoundAsset | AssetProblem {
  const { kind, bytes } = facts.version;
  if (facts.isTrashed) return trashedAsset(reference);
  if (!KINDS_SHOWN.has(kind)) return notAPicture(reference, kind);
  return bytes > maxBytes ? overLimit(reference, bytes, maxBytes) : boundTo(facts);
}
