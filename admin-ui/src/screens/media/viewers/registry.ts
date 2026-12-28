// Which viewer a kind of file has. A new one is a file beside this one, which exports a `FileViewer` (viewer.ts), and
// a line in the table; the details and the list of versions ask here and know no kind. A kind without a line has the
// mark with its type.
//
// These are modules of the dashboard itself. Nothing here loads code of a site, a plugin or anybody else, and a viewer
// that shows what its author wrote as a page or a script must not be added: it would run in the dashboard's origin.
import { fileMark } from './file-mark';
import { picture } from './picture';
import { recording } from './recording';
import { video } from './video';
import type { FileViewer } from './viewer';

/** By the kinds of the catalog; a Map, so no inherited name such as `toString` is a kind. */
const VIEWERS: ReadonlyMap<string, FileViewer> = new Map([
  ['image', picture],
  ['audio', recording],
  ['video', video],
]);

export const viewerOf = (kind: string): FileViewer => VIEWERS.get(kind) ?? fileMark;
