// Whether the places that a backup or a restore is given lie in one another, wherever links lead.
import path from 'node:path';

import { realPlace } from '../../sites/real-place.js';

const isAt = (folder: string, place: string): boolean => {
  const relative = path.relative(folder, place);
  return relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
};

/** Whether one of the two is, or lies in, the other. Neither has to exist. */
export async function doOverlap(one: string, two: string): Promise<boolean> {
  const [a, b] = await Promise.all([one, two].map((place) => realPlace(path.resolve(place))));
  return isAt(a!, b!) || isAt(b!, a!);
}
