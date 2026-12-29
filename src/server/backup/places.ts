// Whether the places that a backup or a restore is given lie in one another, wherever links lead, and also when one
// folder is mounted at two of them: their paths then have nothing in common, but the folder is the same one.
import { statSync } from 'node:fs';
import path from 'node:path';

import { realPlace } from '../../sites/real-place.js';

/** A folder that exists, by its device and number, and the way from it down to a place. */
interface Way {
  folder: string;
  down: string;
}

/** The ways to a place from each folder above it, and from itself. */
async function waysTo(place: string): Promise<Way[]> {
  const real = await realPlace(path.resolve(place));
  const ways: Way[] = [];
  for (let at = real; ; at = path.dirname(at)) {
    const stats = statSync(at, { bigint: true, throwIfNoEntry: false });
    if (stats) ways.push({ folder: `${stats.dev}:${stats.ino}`, down: path.relative(at, real) });
    if (at === path.dirname(at)) return ways;
  }
}

const isBelow = (above: string, down: string): boolean =>
  above === '' || `${down}${path.sep}`.startsWith(above + path.sep);

/** Whether one of the two is, or lies in, the other. Neither has to exist. */
export async function doOverlap(one: string, two: string): Promise<boolean> {
  const [first, second] = await Promise.all([waysTo(one), waysTo(two)]);
  return first.some((a) =>
    second.some((b) => a.folder === b.folder && (isBelow(a.down, b.down) || isBelow(b.down, a.down))),
  );
}
