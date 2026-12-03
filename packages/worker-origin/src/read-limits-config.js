// The read limits of the delivery Worker, from its configuration.
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';

function assetCeilingOf(configured) {
  if (configured === undefined) return WORKER_READ_LIMITS.maxAssetBytes;
  const bytes = Number(configured);
  const isWholeBytes = Number.isSafeInteger(bytes) && bytes > 0;
  if (!isWholeBytes) throw new TypeError(`MAX_ASSET_BYTES must be a whole number of bytes over 0, not ${configured}`);
  return bytes;
}

/** `configuredMaxAssetBytes`: MAX_ASSET_BYTES as set, a string or a number, or undefined for the default. */
export function deliveryReadLimits(configuredMaxAssetBytes) {
  return { ...WORKER_READ_LIMITS, maxAssetBytes: assetCeilingOf(configuredMaxAssetBytes) };
}
