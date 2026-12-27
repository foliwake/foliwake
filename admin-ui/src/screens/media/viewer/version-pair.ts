// The versions of a picture as the viewer walks through them, and which two it compares.
import type { MediaItem } from '../../../api/media-types';

/** Two versions beside each other: `n` on the right, an earlier one on the left. */
export interface Pair {
  left: number;
  right: number;
}

/** The versions of a picture by their number, the earliest first. */
export const numbersOf = (item: MediaItem): number[] => item.versions.map(({ n }) => n).sort((a, b) => a - b);

/** `by` versions on from `n`; null when there is none. */
export function versionBeside(item: MediaItem, n: number, by: number): number | null {
  const numbers = numbersOf(item);
  return numbers[numbers.indexOf(n) + by] ?? null;
}

/** What to compare a version with: the one before it; the first version with the current one. */
export function pairFor(item: MediaItem, n: number): Pair | null {
  if (item.versions.length < 2) return null;
  const before = versionBeside(item, n, -1);
  return before === null ? { left: n, right: item.current } : { left: before, right: n };
}
