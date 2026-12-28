// Which viewer a file has. A new one is a file beside this one, which exports a `FileViewer` (viewer.ts), and a line in
// one of the tables; the details and the list of versions ask here and know no kind. What has no line has the mark with
// its type.
//
// These are modules of the dashboard itself. Nothing here loads code of a site, a plugin or anybody else, and a viewer
// that shows what its author wrote as a page or a script must not be added: it would run in the dashboard's origin.
import type { MediaVersion } from '../../../api/media-types';
import { fileMark } from './file-mark';
import { model } from './model';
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

/** The kind of every file that is only downloaded, whatever is in it. */
const DOWNLOADED = 'file';

/** Of that kind, by the extension its author's file had (`original` of the version). */
const DOWNLOADED_VIEWERS: ReadonlyMap<string, FileViewer> = new Map([['glb', model]]);

export function viewerOf(kind: string, { original }: Pick<MediaVersion, 'original'>): FileViewer {
  const viewer = kind === DOWNLOADED ? DOWNLOADED_VIEWERS.get(original ?? '') : VIEWERS.get(kind);
  return viewer ?? fileMark;
}
