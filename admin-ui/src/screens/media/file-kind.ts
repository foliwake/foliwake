// What the catalog has beside pictures: files with a name, a type and a size, and no small picture. They are listed,
// downloaded, renamed and put in the trash here; adding and replacing them is not on this page yet.
import type { MediaRow, MediaVersion } from '../../api/media-types';

export const isPicture = ({ kind }: Pick<MediaRow, 'kind'>): boolean => kind === 'image';

/** A file the server lets the dashboard play. */
export const isRecording = ({ kind }: Pick<MediaRow, 'kind'>): boolean => kind === 'audio';

/** The type a person knows the file by: of one that is only downloaded, that of its author's file. */
export const formatName = ({ ext, original }: Pick<MediaVersion, 'ext' | 'original'>): string =>
  (original ?? ext).toUpperCase();

/** What a list holds, as one word. */
export const nounOf = (items: readonly MediaRow[]): 'picture' | 'file' => (items.every(isPicture) ? 'picture' : 'file');

/** A larger file would be held whole by the page before the browser saves it. */
const DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024;

export const isTooLargeToDownload = ({ bytes }: Pick<MediaVersion, 'bytes'>): boolean => bytes > DOWNLOAD_MAX_BYTES;

/** How a page names such an item: it is linked, not shown. */
export const LINK_IT = 'Link it in a page: [text](asset:…).';
