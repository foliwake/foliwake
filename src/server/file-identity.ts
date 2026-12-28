// What changes when the contents of a file do: another file at the path, or the same one written to. A dev server that
// checked a file goes by it, so that the many range requests of one playback do not read the whole file again.
import type { Stats } from 'node:fs';

export const identityOf = ({ dev, ino, size, mtimeMs, ctimeMs }: Stats): string =>
  [dev, ino, size, mtimeMs, ctimeMs].join(':');
