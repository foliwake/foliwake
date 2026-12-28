// The files that pages of `foliwake dev` show, each kind by its own provider: data files and image variants of the
// content folder, the code pictures of collections, and pictures of the media catalog.
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';

import type { DevCollections } from '../collections/dev-inputs.js';
import type { DataSettings } from '../files/kinds.js';
import type { LocalMediaProvider } from '../media/index.js';
import { type DevPictures, type PictureOf, devPictures } from './dev-assets.js';
import { isPictureRequest, serveCollectionPicture } from './dev-collections.js';
import { isDevDataRequest, serveDevData } from './dev-data.js';
import { isDownloadAddress } from './dev-downloads.js';
import { devMediaProvider, serveMediaVariant } from './dev-media.js';
import { NotFound } from './local-code.js';

export interface DevFilesOptions {
  cwd: string;
  contentRoot: string;
  data: DataSettings | null;
  collections: DevCollections | null;
}

export interface DevFiles extends DevFilesOptions {
  media: LocalMediaProvider;
  pictures: DevPictures;
}

/** One long-lived provider of each kind: decode validation is memoised, variants are cached on disk. */
export const devFiles = (options: DevFilesOptions): DevFiles => ({
  ...options,
  media: devMediaProvider(options.cwd, options.contentRoot, options.data),
  pictures: devPictures(options.cwd),
});

export interface FileRequest {
  /** The path as asked, and its decoded segments. */
  path: string;
  segments: readonly string[];
  query: URLSearchParams;
  method: string | undefined;
  headers: IncomingHttpHeaders;
}

/** Answers a request for one of these files; false for any other path. `pictureOf`: the catalog pictures shown now. */
export async function serveDevFile(res: ServerResponse, files: DevFiles, request: FileRequest, pictureOf: PictureOf) {
  const { cwd, contentRoot, data, collections, media, pictures } = files;
  const { path, segments, query, method, headers } = request;
  if (isDownloadAddress(path)) throw new NotFound();
  const [first, ...rest] = segments;
  if (first === 'media' && isDevDataRequest(data, rest)) {
    await serveDevData(res, { contentRoot, data, rest, method, headers });
    return true;
  }
  if (first === 'media' && segments.length > 1) {
    await serveMediaVariant(res, media, rest, query, method);
    return true;
  }
  if (isPictureRequest(collections, segments)) {
    await serveCollectionPicture(res, cwd, segments, method);
    return true;
  }
  return pictures.serve(res, { path, query, method }, pictureOf);
}
