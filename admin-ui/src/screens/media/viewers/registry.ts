// Which viewer a file has. A new one is a file beside this one, which exports a `FileViewer` (viewer.ts), and a line in
// one of the tables; the details and the list of versions ask here and know no kind. What has no line has the mark with
// its type.
//
// These are modules of the dashboard itself. Nothing here loads code of a site, a plugin or anybody else, and a viewer
// that shows what its author wrote as a page or a script must not be added: it would run in the dashboard's origin. So
// HTML is shown as text, an SVG as a picture, and only a PDF in a frame.
import type { MediaVersion } from '../../../api/media-types';
import { drawing } from './drawing';
import { fileMark } from './file-mark';
import { model } from './model';
import { pdf } from './pdf';
import { picture } from './picture';
import { recording } from './recording';
import { text } from './text';
import { video } from './video';
import type { FileViewer } from './viewer';

/** By the kinds of the catalog; a Map, so no inherited name such as `toString` is a kind. */
const VIEWERS: ReadonlyMap<string, FileViewer> = new Map([
  ['image', picture],
  ['audio', recording],
  ['video', video],
  ['text', text],
  ['geojson', text],
]);

/** The kind of every file that is only downloaded, whatever is in it. */
const DOWNLOADED = 'file';

/** Files whose text is read by people; also those a browser would run or show as a page, whose text is safe to read. */
const TEXT_FILES = [
  ...['md', 'txt', 'log', 'csv', 'tsv', 'json', 'jsonl', 'geojson', 'xml', 'yaml', 'yml', 'toml', 'ini', 'vtt', 'srt'],
  ...['html', 'htm', 'css', 'js', 'mjs'],
];

/** Of that kind, by the extension its author's file had (`original` of the version). */
const DOWNLOADED_VIEWERS: ReadonlyMap<string, FileViewer> = new Map([
  ['glb', model],
  ['svg', drawing],
  ['pdf', pdf],
  ...TEXT_FILES.map((extension) => [extension, text] as const),
]);

export function viewerOf(kind: string, { original }: Pick<MediaVersion, 'original'>): FileViewer {
  const viewer = kind === DOWNLOADED ? DOWNLOADED_VIEWERS.get(original ?? '') : VIEWERS.get(kind);
  return viewer ?? fileMark;
}
