// What a kind of file is looked at with (registry.ts says which kind has which viewer). A viewer is told everything by
// its props: it makes no address, reads no session and calls no API, so it is the same for every site and server.
import type { ComponentType } from 'react';

import type { ThumbnailProfile } from '../../../api/media-files';
import type { SizedVersion } from '../../../api/media-types';

/**
 * The file of one version, for as long as the viewer is shown. A viewer uses what its kind needs; a way to read the
 * file that a new kind needs, such as parts of its bytes, is one more member here and in source.ts.
 */
export interface FileSource {
  /** Where the browser's own player reads the file, in parts. The server lets it have a recording or a video only. */
  address: string;
  /** A small picture of it; only of a picture. */
  thumbnail(profile: ThumbnailProfile, signal: AbortSignal): Promise<Blob>;
  /**
   * Its bytes: all of a file of at most `most`, else the first `most` of it, so whoever needs the whole file compares
   * `most` with the size of the version. Fails with a reason in words; `signal` ends it.
   */
  read(most: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  /** Downloads the file, to be kept under its name. Fails with a reason in words. */
  save(): Promise<void>;
  /** Why the server does not let the browser play the file, in words; null when it does. */
  whyUnplayed(signal: AbortSignal): Promise<string | null>;
}

export interface ViewerProps {
  /** The id of the item: the same for all its versions. */
  item: string;
  title: string;
  /** What a picture shows, in words; the title of an item that has none. */
  spoken: string;
  /** Its number, type and size. */
  version: SizedVersion;
  source: FileSource;
  /** Opens the picture viewer over the whole window. */
  onLook: () => void;
}

export interface FileViewer {
  /** The current file, at the top of the details. */
  Details: ComponentType<ViewerProps>;
  /** The file of one version, in the list of versions. */
  Version: ComponentType<ViewerProps>;
  /** Where that stands: before the words of the version, or below them over the whole width. */
  versionPlace: 'before' | 'below';
  /** Said after the type and size of the current file. */
  note: string | null;
}
