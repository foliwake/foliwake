// Where a path really is, also when it does not exist yet.
import { realpath } from 'node:fs/promises';
import path from 'node:path';

/** The path with the links of its longest existing beginning resolved. */
export async function realPlace(place: string): Promise<string> {
  let current = place;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return place;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}
