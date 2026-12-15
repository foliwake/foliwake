// The store keys of index pieces. Roots and shards share one shape: both are named by the SHA-256 of their bytes.
import type { Channel, Digest } from './format.js';

/** The key of a live index piece: a root or a shard, by the hex of its digest. */
export const ELIGIBILITY_KEY = /^eligibility\/sha256\/[0-9a-f]{64}$/;

const PIECE_PREFIX = 'eligibility/sha256/';
const PREVIEW_PREFIX = 'preview/';

/** The store key of the piece with this digest on this channel. The preview channel keeps its own copy. */
export function eligibilityKey(channel: Channel, digest: Digest): string {
  const hex = digest.slice('sha256:'.length);
  const key = `${PIECE_PREFIX}${hex}`;
  return channel === 'preview' ? `${PREVIEW_PREFIX}${key}` : key;
}
