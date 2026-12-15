// The broker's view of the eligibility index, in the broker's own terms: which keys hold index pieces, and the
// most bytes one may have. The only broker file that knows the index; read-broker.ts imports this file and
// nothing of the package.
//
// A piece (a root or a shard) is public by its shape alone and read whole, never as an asset. Roots and
// shards share the shape, so the ceiling here is the root's; the tighter shard ceiling is the reader's, per read.
import { ELIGIBILITY_KEY, ELIGIBILITY_LIMITS } from '@foliwake/eligibility';

/** A key class the broker serves to anyone, and the ceiling its objects are held to. */
export interface PublicKeyClass {
  pattern: RegExp;
  maxBytes: number;
}

/** Index pieces: public by shape, complete objects only, never larger than a root may be. */
export const INDEX_PIECES: PublicKeyClass = Object.freeze({
  pattern: ELIGIBILITY_KEY,
  maxBytes: ELIGIBILITY_LIMITS.rootMaxBytes,
});
